// `agentrun pi`'s TUI (lib/pi-tui.mjs) as a client of a run, against a stand-in of the run's attach route (a WebSocket
// server in this process speaking the attach frames), drawn on a terminal emulator of the test's. The history and the
// live messages are drawn with pi's components; a typed line goes to the run and shows only once the run sends it back;
// a refusal in an ack is said word for word; Esc stops a turn only while one runs; the commands the run decides are
// refused here without asking it; control sequences in what the run sends are drawn inert; a lost connection is dialed
// again with a fresh history, and any other close ends the TUI.
import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { stripVTControlCharacters } from "node:util";
import { UserMessageComponent } from "@earendil-works/pi-coding-agent";
import * as T from "@earendil-works/pi-tui";
import xterm from "@xterm/headless";
import { WebSocketServer } from "ws";
import { panePrintable, spoken, waitProgress } from "../lib/pane.mjs";
import { PI } from "../lib/pi.mjs";
import { commandFor, footerLine, inert, NEW_RUN, NOT_OFFERED, parkOf, PiScreen, runPiTui } from "../lib/pi-tui.mjs";
import { runTui } from "../lib/run-tui.mjs";

const TOKEN = "pi-tui-test-token-0123456789";

async function until(check, what, ms = 10_000) {
  const end = Date.now() + ms;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}
const settle = (ms = 150) => new Promise((resolve) => setTimeout(resolve, ms));
const count = (text, part) => text.split(part).length - 1;

/** A terminal of the test's, drawn by a terminal emulator: `screen()` the text it shows, `titles` each title a sequence
 *  set, `raw` every byte the TUI wrote, `type(keys)` keys typed into it. */
function terminal(columns = 110, rows = 50) {
  const vt = new xterm.Terminal({ cols: columns, rows, scrollback: 2000, allowProposedApi: true });
  const titles = [];
  vt.onTitleChange((title) => titles.push(title));
  let input;
  const term = {
    raw: "",
    titles,
    start: (onInput) => void (input = onInput),
    stop: () => undefined,
    drainInput: async () => undefined,
    write: (data) => {
      term.raw += data;
      vt.write(data);
    },
    get columns() { return columns; },
    get rows() { return rows; },
    get kittyProtocolActive() { return false; },
    moveBy: () => undefined,
    hideCursor: () => undefined,
    showCursor: () => undefined,
    clearLine: () => undefined,
    clearFromCursor: () => undefined,
    clearScreen: () => undefined,
    setTitle: () => undefined,
    setProgress: () => undefined,
    setProgramStatus: () => undefined,
    type: async (keys) => {
      input(keys);
      await settle(40);
    },
    async screen() {
      await new Promise((resolve) => vt.write("", resolve));
      const buffer = vt.buffer.active;
      return Array.from({ length: buffer.length }, (_, i) => buffer.getLine(i)?.translateToString(true) ?? "").join("\n");
    },
  };
  return term;
}

const usage = { input: 1200, output: 80, cacheRead: 0, cacheWrite: 0, totalTokens: 1280 };
const assistant = (content, stopReason = "stop") => ({ role: "assistant", content, api: "anthropic-messages", provider: "agentrun-session", model: "claude-sonnet-5-5", usage, stopReason, timestamp: 1 });
const user = (content) => ({ role: "user", content, timestamp: 1 });
// A tool result as the pi adapter stores it: text alone, no details.
const result = (id, name, text, isError = false) => ({ role: "toolResult", toolCallId: id, toolName: name, content: [{ type: "text", text }], isError, timestamp: 1 });

const HISTORY = [
  user("Look at src/add.ts, fix the off-by-one, and run the tests."),
  assistant([{ type: "text", text: "I'll read the file first." }, { type: "toolCall", id: "toolu_r1", name: "read", arguments: { path: "src/add.ts" } }], "toolUse"),
  result("toolu_r1", "read", "export function add(a: number, b: number) {\n  return a + b + 1;\n}\n"),
  assistant([{ type: "text", text: "Now the tests." }, { type: "toolCall", id: "toolu_b1", name: "bash", arguments: { command: "npm test", timeout: 120 } }], "toolUse"),
  result("toolu_b1", "bash", "> node --test\n\n# tests 12\n# pass 12\n# fail 0\n"),
  assistant([{ type: "text", text: "Fixed `add` and all **12** tests pass." }]),
];

/** A stand-in of the run's attach route: each connection is sent `hub.history` (a function: a fresh one each time) at
 *  once; what the TUI sends is kept in `got` and acked unless `acks` is off; `send(frame)` speaks to the newest
 *  connection, `drop(code)` closes it (1006: the TCP connection cut, as a lost network leaves it). `attach` dials it as
 *  `agentrun pi` does, the person's key in the header. */
async function hubOf(t, history = { history: HISTORY, open: false, model: "claude-sonnet-5-5" }) {
  const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await once(server, "listening");
  const hub = { history, got: [], sockets: [], auths: [], closes: [], acks: true, asked: [], tells: true };
  server.on("connection", (ws, req) => {
    hub.auths.push(req.headers.authorization);
    hub.sockets.push(ws);
    ws.on("close", (code) => hub.closes.push(code));
    ws.on("message", (data) => {
      const frame = JSON.parse(data.toString());
      // What the TUI asks before it decides on a kept stop: the run refuses it by its ack, after all it sent before.
      if (frame.event?.type === "get_state") return void (hub.asked.push(frame.ack), hub.tells && hub.tell(ws));
      hub.got.push(frame);
      if (hub.acks && frame.ack) ws.send(JSON.stringify({ ack: frame.ack }));
    });
    ws.send(JSON.stringify(typeof hub.history === "function" ? hub.history() : hub.history));
  });
  const url = `ws://127.0.0.1:${server.address().port}/v2/runs/run-7/attach/pi`;
  hub.attach = async () => new WebSocket(url, { headers: { authorization: `Bearer ${TOKEN}` } });
  hub.send = (frame) => hub.sockets.at(-1).send(JSON.stringify(frame));
  hub.tell = (ws = hub.sockets.at(-1)) => ws.send(JSON.stringify({ ack: hub.asked.at(-1), error: { message: NOT_OFFERED } }));
  hub.live = (...events) => events.forEach((event) => hub.send({ message: event }));
  hub.drop = (code, reason = "") => (code === 1006 ? hub.sockets.at(-1).terminate() : hub.sockets.at(-1).close(code, reason));
  t.after(() => new Promise((resolve) => (server.clients.forEach((ws) => ws.terminate()), server.close(resolve))));
  return hub;
}

/** The TUI on the stand-in: `{ term, result }`, ended at the test's end whatever happened (else it would dial again). */
async function tuiOf(t, hub, options = {}) {
  const term = terminal();
  let end;
  const ended = new Promise((resolve) => (end = resolve));
  const result = runPiTui({ runId: "run-7", attach: hub.attach, terminal: term, ended, redialMs: 10, ...options });
  t.after(async () => (end("test-ended"), await result));
  await until(async () => (await term.screen()).includes("pi on AgentRun, run run-7"), "the TUI");
  return { term, result };
}

test("the TUI's pi packages are the launcher's own dependencies: pi-coding-agent at the version the server runs, pi-tui at the one that pi draws with", () => {
  const own = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).dependencies;
  const serve = JSON.parse(readFileSync(new URL("../../serve/package.json", import.meta.url), "utf8")).dependencies;
  const pi = JSON.parse(readFileSync(new URL("../package.json", import.meta.resolve("@earendil-works/pi-coding-agent")), "utf8"));
  assert.equal(own["@earendil-works/pi-coding-agent"], serve["@earendil-works/pi-coding-agent"], "the pi the server runs");
  assert.equal(own["@earendil-works/pi-tui"], pi.dependencies["@earendil-works/pi-tui"], "the pi-tui that pi draws with");
});

test("a line typed is a command for the run (a prompt; while it works a steer; with Alt+Enter a follow-up), this TUI's own, or refused here in the hub's words", () => {
  assert.deepEqual(commandFor("fix it"), { send: { type: "prompt", message: "fix it" } });
  assert.deepEqual(commandFor("and this", { working: true }), { send: { type: "steer", message: "and this" } });
  assert.deepEqual(commandFor("later", { working: true, followUp: true }), { send: { type: "follow_up", message: "later" } });
  assert.deepEqual(commandFor("/help"), { local: "help" });
  for (const line of ["/quit", "/exit"]) assert.deepEqual(commandFor(line), { local: "quit" });
  assert.deepEqual(commandFor("/usr/bin is where"), { send: { type: "prompt", message: "/usr/bin is where" } }, "a path is text");
  assert.deepEqual(commandFor("/review the diff"), { send: { type: "prompt", message: "/review the diff" } }, "a name of no one's here goes as typed");
  assert.equal(commandFor("   "), undefined);
  assert.deepEqual(commandFor("!ls -la"), { shell: "ls -la" });
  assert.match(commandFor("!! env").refused, /cannot hide.*model/i);
  assert.match(commandFor("!  ").refused, /command/);
  for (const line of ["/model gpt-x", "/thinking high", "/compact keep the plan", "/raise-cap 5", "/login", "/logout", "/settings", "/scoped-models", "/reload", "/trust", "/bug"]) assert.deepEqual(commandFor(line), { refused: NOT_OFFERED }, line);
  for (const line of ["/new", "/resume", "/tree", "/fork", "/clone", "/import", "/name the plan", "/export", "/share"]) assert.deepEqual(commandFor(line), { refused: NEW_RUN }, line);
  assert.equal(NOT_OFFERED, "agentrun: the run decides this itself. From this terminal you can send it messages, and stop it with Esc");
  assert.equal(NEW_RUN, "agentrun: a new conversation is a new run: start one with agentrun pi");
});

test("this terminal's own commands run only as the whole line: with more on it, the line goes to the run as typed", () => {
  for (const name of ["help", "hotkeys", "copy", "session", "quit", "exit"]) {
    assert.deepEqual(commandFor(`  /${name} \n`), { local: name === "exit" ? "quit" : name }, name);
    for (const line of [`/${name} is what the button should say`, `/${name}\nand a second line`]) {
      assert.deepEqual(commandFor(line), { send: { type: "prompt", message: line } }, line);
      assert.deepEqual(commandFor(line, { working: true }), { send: { type: "steer", message: line } }, line);
      assert.deepEqual(commandFor(line, { followUp: true }), { send: { type: "follow_up", message: line } }, line);
    }
  }
});

test("a line that begins with /quit is sent to the run and the terminal stays", async () => {
  const sent = [];
  const screen = new PiScreen({ terminal: terminal(), runId: "run-1", send: async (event) => (sent.push(event), {}), quit: () => assert.fail("left") });
  screen.frame({ history: [] });
  await typeIn(screen.editor, "/quit is what the button should say\r");
  assert.deepEqual(sent, [{ type: "prompt", message: "/quit is what the button should say" }]);
});

test("a long paste reaches the run whole, however it is sent", async () => {
  const lines = Array.from({ length: 30 }, (_, i) => `line ${i + 1}`).join("\n");
  const paste = `\x1b[200~${lines}\x1b[201~`;
  const rows = [
    ["Enter", [paste, "\r"], [lines]],
    ["Alt+Enter", [paste, "\x1b\r"], [lines]],
    ["recalled with the up arrow", [paste, "\x1b\r", "\x1b[A", "\r"], [lines, lines]],
    ["in the editor while an earlier message is refused", ["first", "\r", paste, "refuse", "\r"], ["first", `first\n${lines}`]],
  ];
  for (const [name, keys, messages] of rows) {
    const sent = [];
    let refuse;
    const send = (event) => new Promise((resolve) => (sent.push(event.message), (refuse ??= resolve)));
    const screen = new PiScreen({ terminal: terminal(), runId: "run-1", send });
    screen.frame({ history: [] });
    for (const key of keys) {
      if (key === "refuse") refuse({ error: { message: "agentrun: refused" } });
      else screen.editor.handleInput(key);
      await new Promise((resolve) => setImmediate(resolve));
    }
    assert.deepEqual(sent, messages, name);
  }
});

test("every pi built-in has an explicit local action or a refusal", async () => {
  // pi's own list, from the pinned pi: a command a later pi adds is sent as text only once someone decided it should be.
  const { BUILTIN_SLASH_COMMANDS } = await import(new URL("./core/slash-commands.js", import.meta.resolve("@earendil-works/pi-coding-agent")).href);
  assert.ok(BUILTIN_SLASH_COMMANDS.length > 20);
  for (const { name } of BUILTIN_SLASH_COMMANDS) {
    const action = commandFor(`/${name}`);
    if (["quit", "hotkeys", "copy", "session"].includes(name)) assert.deepEqual(action, { local: name });
    else assert.ok(action.refused, `/${name}`);
  }
});

// Let pi update its suggestions between keystrokes, just as on a terminal.
async function typeIn(editor, keys) {
  for (const key of keys) {
    editor.handleInput(key);
    await new Promise((resolve) => setImmediate(resolve));
  }
}

test("/ opens pi's list of just the five local commands, and Tab completes /co", async () => {
  const { editor } = new PiScreen({ terminal: terminal(), runId: "run-1" });
  await typeIn(editor, "/");
  assert.ok(editor.isShowingAutocomplete());
  const rows = editor.render(110).slice(3).map((line) => stripVTControlCharacters(line).match(/[a-z]+/)?.[0]);
  assert.deepEqual(rows.sort(), ["copy", "help", "hotkeys", "quit", "session"]);
  await typeIn(editor, "co\t");
  assert.equal(editor.getText().trim(), "/copy");
  assert.equal(editor.isShowingAutocomplete(), false);
});

test("letters and Enter in one input run the command they name, not the one the open list still marks", async () => {
  for (const [first, rest, asked] of [["/", "q\r", "quit"], ["/", "se\r", "session"], ["", "/q\r", "quit"], ["/", "session\r", "session"], ["/", "h\r", "help"], ["/h", "o\r", "hotkeys"], ["/", "q\t\r", "quit"]]) {
    const sent = [];
    const screen = new PiScreen({ terminal: terminal(), runId: "run-1", send: async (event) => (sent.push(event), {}), quit: () => {} });
    screen.frame({ history: [] });
    await typeIn(screen.editor, first);
    if (first) assert.ok(screen.editor.isShowingAutocomplete(), first);
    for (const key of rest) screen.editor.handleInput(key);
    assert.equal(screen.typed.at(-1), `/${asked}`, JSON.stringify(first + rest));
    assert.deepEqual(sent, []);
    assert.equal(screen.editor.getText(), "");
    // Typed key by key, the list gives the same.
    const slow = new PiScreen({ terminal: terminal(), runId: "run-1", quit: () => {} });
    await typeIn(slow.editor, first + rest);
    assert.equal(slow.typed.at(-1), `/${asked}`, `${JSON.stringify(first + rest)}, key by key`);
  }
});

test("Enter completes /he and runs /help, which explains the list", async () => {
  const screen = new PiScreen({ terminal: terminal(), runId: "run-1" });
  await typeIn(screen.editor, "/he\r");
  assert.match(chatText(screen), /Type \/ .*commands/);
  assert.match(chatText(screen), /Tab.*Enter.*Esc/);
  assert.equal(screen.editor.getText(), "");
});

test("Esc closes the command list while working, then another Esc stops the turn", async (t) => {
  const hub = await hubOf(t, { history: [], open: true });
  const { term } = await tuiOf(t, hub);
  await until(async () => (await term.screen()).includes("Working."), "the turn");
  await term.type("/");
  assert.match(await term.screen(), /hotkeys/);
  await term.type("\x1b");
  assert.doesNotMatch(await term.screen(), /hotkeys/);
  assert.deepEqual(hub.got, []);
  await term.type("\x1b");
  await until(() => hub.got.length, "the stop");
  assert.deepEqual(hub.got.map(({ event }) => event), [{ type: "abort" }]);
});

test("paths and prompt names are sent as typed, with no local file suggestions", async () => {
  const sent = [];
  const screen = new PiScreen({ terminal: terminal(), runId: "run-1", send: async (event) => (sent.push(event), {}) });
  screen.frame({ history: [] });
  for (const message of ["/tmp/x is broken", "/review the diff", "/hi", "/hp", "see /tmp/"]) {
    await typeIn(screen.editor, message);
    assert.equal(screen.editor.isShowingAutocomplete(), false, message);
    await typeIn(screen.editor, "\r");
    assert.deepEqual(sent.at(-1), { type: "prompt", message });
  }
  // The path and Enter may arrive together, before pi finishes updating the open list.
  await typeIn(screen.editor, "/");
  for (const key of "tmp/x is broken\r") screen.editor.handleInput(key);
  assert.deepEqual(sent.at(-1), { type: "prompt", message: "/tmp/x is broken" });
  await typeIn(screen.editor, "/tmp/\t");
  assert.equal(screen.editor.isShowingAutocomplete(), false);
  assert.equal(screen.editor.getText(), "/tmp/");
});

test("/hotkeys lists the application bindings and their actions", () => {
  const screen = new PiScreen({ terminal: terminal(), runId: "run-1" });
  screen.submit("/hotkeys");
  const keys = chatText(screen);
  for (const row of [/Esc .*Stop the turn/i, /Ctrl\+C .*Clear the editor/i, /Ctrl\+D .*Leave/i, /Ctrl\+O .*Show tools/i, /Alt\+Enter .*Queue a message/i]) assert.match(keys, row);
});

test("/session gives the run, model and return command from the history alone", () => {
  const screen = new PiScreen({ terminal: terminal(), runId: "run-1" });
  screen.frame({ history: [], model: "example-model" });
  screen.submit("/session");
  assert.match(chatText(screen), /Run run-1\nModel example-model\nagentrun pi --run run-1/);
});

test("/changelog explains the terminal's limitation in one sentence", () => {
  const screen = new PiScreen({ terminal: terminal(), runId: "run-1" });
  screen.submit("/changelog");
  assert.equal(chatText(screen), "agentrun pi does not show Pi's changelog.");
});

test("/copy with no answer leaves the clipboard alone", async () => {
  const copied = [];
  const screen = new PiScreen({ terminal: terminal(), runId: "run-1", copyToClipboard: async (text) => copied.push(text) });
  screen.frame({ history: [user("Hello")] });
  await screen.submit("/copy");
  assert.deepEqual(copied, []);
  assert.match(chatText(screen), /No answer to copy yet/);
});

test("/copy sends the latest answer's text to the local clipboard and reports success or failure", async () => {
  const copied = [];
  const screen = new PiScreen({ terminal: terminal(), runId: "run-1", copyToClipboard: async (text) => {
    if (copied.length === 2) throw new Error("unavailable");
    copied.push(text);
  } });
  screen.frame({ history: HISTORY });
  screen.frame({ message: { type: "message_end", message: assistant([], "toolUse") } });
  await screen.submit("/copy");
  assert.match(chatText(screen), /Copied the last answer to the local clipboard/);
  screen.frame({ message: { type: "message_end", message: assistant([{ type: "text", text: "New " }, { type: "text", text: "**answer**" }]) } });
  await screen.submit("/copy");
  assert.deepEqual(copied, ["Fixed `add` and all **12** tests pass.", "New **answer**"]);
  await screen.submit("/copy");
  assert.match(chatText(screen), /Could not copy/);
  assert.equal(count(chatText(screen), "Copied the last answer"), 2);
  screen.frame({ message: { type: "message_end", message: assistant([]) } });
  await screen.submit("/copy");
  assert.match(chatText(screen), /No answer to copy yet/);
  screen.frame({ history: HISTORY });
  screen.frame({ history: [] });
  await screen.submit("/copy");
  assert.match(chatText(screen), /No answer to copy yet/);
});

test("/copy still has the answer after a paused run is woken, and an empty final answer brings no older one back at a pause", async () => {
  const copied = [];
  const screen = new PiScreen({ terminal: terminal(), runId: "run-1", copyToClipboard: async (text) => copied.push(text) });
  const answer = "Fixed `add` and all **12** tests pass.";
  screen.frame({ history: HISTORY });
  screen.frame({ message: { type: "message_end", message: assistant([]) } });
  const before = count(chatText(screen), "tests pass.");
  screen.pause("paused", { answer });
  assert.equal(count(chatText(screen), "tests pass."), before, "the answer drawn already is not drawn again");
  screen.frame({ history: HISTORY });
  screen.pause("paused", { answer });
  screen.lastAnswer = ""; // as a message that wakes the run leaves it
  await screen.submit("/copy");
  assert.deepEqual(copied, [answer]);
});

test("/copy takes the answer as the screen shows it: no sign a terminal acts on, every line, tab and joined emoji whole", async (t) => {
  const copied = [];
  const raw = "one\x1b[2J\rtwo\u202Ethree\n\tfour \u{1F469}\u200D\u{1F4BB}";
  const clean = "one[2Jtwothree\n\tfour \u{1F469}\u200D\u{1F4BB}";
  const hub = await hubOf(t, { history: [user("Hello"), assistant([{ type: "text", text: raw }])] });
  const { term } = await tuiOf(t, hub, { copyToClipboard: async (text) => copied.push(text) });
  await until(async () => (await term.screen()).includes("twothree"), "the history");
  const copy = async (count) => {
    await term.type("/copy");
    await term.type("\r");
    await until(() => copied.length === count, "the copy");
  };
  await copy(1);
  hub.live({ type: "message_end", message: assistant([{ type: "text", text: `live ${raw}` }]) });
  await until(async () => (await term.screen()).includes("live one"), "the live answer");
  await copy(2);
  assert.deepEqual(copied, [clean, `live ${clean}`]);
  assert.equal(parkOf({ idle_paused: true, result: { final_answer: raw } }).answer, clean, "and a paused run's answer is made inert as it is read");
});

test("/quit leaves locally", () => {
  const left = [];
  const screen = new PiScreen({ terminal: terminal(), runId: "run-1", quit: (why) => left.push(why) });
  screen.submit("/quit");
  assert.deepEqual(left, ["quit"]);
});

test("the footer stays one line at any width: the folder goes first, the model and the link state stay", () => {
  const parts = [{ text: "/workspace", drop: 1 }, { text: "claude-sonnet-5-5" }, { text: "reconnecting" }];
  assert.equal(footerLine(parts, 120), "/workspace  claude-sonnet-5-5  reconnecting");
  assert.equal(footerLine(parts, 40), "claude-sonnet-5-5  reconnecting");
  const narrow = footerLine(parts, 20);
  // eslint-disable-next-line no-control-regex
  assert.ok(narrow.replace(/\x1b\[[0-9;]*m/g, "").length <= 20, narrow);
  assert.ok(narrow.startsWith("claude-sonnet"), narrow);
});

test("a long wait in the Pi footer keeps the elapsed seconds on one row", (t) => {
  const screen = new PiScreen({ terminal: terminal(), send: async () => ({}), quit: () => undefined, runId: "run-1" });
  t.mock.timers.enable({ apis: ["Date", "setInterval"] });
  const progress = waitProgress((words, elapsed) => screen.setLink(words, { elapsed }));
  t.after(() => progress.stop());
  progress.show({ status: "queued", claim: null, waiting: { for: "runner", ahead: 2, message: "Waiting for a free runner. Runs ahead of it: 2." } });
  t.mock.timers.tick(4000);
  const rows = screen.footer.render(50);
  assert.equal(rows.length, 1);
  assert.ok(T.visibleWidth(rows[0]) <= 49);
  assert.match(rows[0], /Waiting for a free runner/);
  assert.match(rows[0], / \(4 s\)/);
});

test("a leave reads and drops the key events still on their way before it stops the screen, as pi's own quit does: Ctrl+D's release never reaches the shell", async () => {
  const done = [];
  let drained;
  const term = { ...terminal(), drainInput: (ms) => (done.push(`drain ${ms}`), new Promise((resolve) => (drained = resolve))), stop: () => void done.push("stop") };
  const screen = new PiScreen({ terminal: term, send: async () => ({}), quit: () => undefined, runId: "run-1" });
  screen.start();
  const stopping = screen.stop();
  await settle(20);
  assert.deepEqual(done, ["drain 1000"], "the screen stays up while the drain still reads");
  drained();
  await stopping;
  assert.deepEqual(done, ["drain 1000", "stop"]);
});

test("AgentRun's web_fetch and web_search are drawn for a person, not as the JSON the model reads: the page's title, status and length, the start of its text, where the part is in the page, its links counted; expanded, every link", () => {
  const screen = new PiScreen({ terminal: terminal(), send: async () => ({}), quit: () => undefined, runId: "run-1" });
  const drawn = (expanded = false) => {
    const component = screen.chat.children.at(-1);
    component.setExpanded(expanded);
    // eslint-disable-next-line no-control-regex
    return component.render(110).join("\n").replace(/\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(\x07|\x1b\\)/g, "");
  };
  const links = Array.from({ length: 240 }, (_, i) => `https://example.com/page-${i}`);
  const page = { ok: true, url: "https://example.com/doc", status: 200, title: "Example Doc", text: "# Example Doc\nFirst line of the page.\nSecond line.\nThird line.\nFourth line, beyond the preview.", chars: 20000, truncated: true, original_chars: 85000, next_offset: 20000, links, via: "direct" };
  const fetched = `${JSON.stringify(page)}\nCharacters 0-20000 of 85000: call web_fetch again with offset=20000 for the rest.`;
  screen.event({ type: "tool_execution_start", toolCallId: "w1", toolName: "web_fetch", args: { url: "https://example.com/doc" } });
  screen.event({ type: "tool_execution_end", toolCallId: "w1", toolName: "web_fetch", result: { content: [{ type: "text", text: fetched }] }, isError: false });
  const short = drawn();
  assert.match(short, /web_fetch https:\/\/example\.com\/doc/);
  assert.match(short, /Example Doc · 200 · 20,000 chars · via direct/);
  assert.match(short, /First line of the page\./);
  assert.doesNotMatch(short, /Fourth line/, "the text's start alone");
  assert.match(short, /offset=20000/, "where the part is, and the offset that reads on");
  assert.match(short, /240 links/);
  assert.doesNotMatch(short, /page-17|"links"|\{"ok"/, "no link listed, no JSON");
  const long = drawn(true);
  assert.match(long, /Fourth line/);
  assert.match(long, /page-239/, "expanded, every link");

  const hits = [{ url: "https://a.example/x", title: "Result A", snippet: "Snippet of A." }, { url: "https://b.example/y", title: "Result B", snippet: "Snippet of B." }];
  screen.event({ type: "tool_execution_start", toolCallId: "s1", toolName: "web_search", args: { objective: "find the docs" } });
  screen.event({ type: "tool_execution_end", toolCallId: "s1", toolName: "web_search", result: { content: [{ type: "text", text: `${JSON.stringify({ provider: "exa", objective: "find the docs", queries: [], results: hits })}\nCite the URL of each result you rely on.` }] }, isError: false });
  const searched = drawn();
  assert.match(searched, /web_search find the docs/);
  assert.match(searched, /2 results · exa/);
  assert.match(searched, /Result A https:\/\/a\.example\/x/);
  assert.doesNotMatch(searched, /Snippet of A|\{"provider"/);
  assert.match(drawn(true), /Snippet of A\./);

  // A page refused, and an answer that is no JSON (the call's own error): said as they are.
  screen.event({ type: "tool_execution_start", toolCallId: "w2", toolName: "web_fetch", args: { url: "http://10.0.0.1/" } });
  screen.event({ type: "tool_execution_end", toolCallId: "w2", toolName: "web_fetch", result: { content: [{ type: "text", text: JSON.stringify({ ok: false, url: "http://10.0.0.1/", refused: "a private address" }) }] }, isError: false });
  assert.match(drawn(), /a private address/);
  screen.event({ type: "tool_execution_start", toolCallId: "w3", toolName: "web_fetch", args: { url: "https://example.com/" } });
  screen.event({ type: "tool_execution_end", toolCallId: "w3", toolName: "web_fetch", result: { content: [{ type: "text", text: "Request timed out" }] }, isError: true });
  assert.match(drawn(), /Request timed out/);
});

test("at attach the screen is the run's history, drawn with pi's renderers, its model in the footer; nothing is asked of the run, and the attach carries the person's key", async (t) => {
  const hub = await hubOf(t);
  const { term } = await tuiOf(t, hub);
  const screen = await until(async () => ((text) => text.includes("Fixed add and all 12 tests pass.") && text)(await term.screen()), "the history");
  for (const part of ["Look at src/add.ts, fix the off-by-one, and run the tests.", "I'll read the file first.", "read src/add.ts", "$ npm test (timeout 120s)", "# pass 12", "claude-sonnet-5-5"]) assert.ok(screen.includes(part), `${part}\n${screen}`);
  assert.doesNotMatch(screen, /Working\./, "the run is not working");
  await settle();
  assert.deepEqual(hub.got, [], "no get_state, get_messages, get_session_stats or new_session: the history is the screen");
  assert.deepEqual(hub.auths, [`Bearer ${TOKEN}`]);
});

test("a history the run could not read is said so, never drawn as an empty conversation; a cut one says only the latest part is shown; an open one shows the run working", async (t) => {
  const hub = await hubOf(t, { history: [], open: false, error: "agentrun: this run's conversation could not be read" });
  const { term } = await tuiOf(t, hub);
  await until(async () => (await term.screen()).includes("agentrun: this run's conversation could not be read"), "the error");
  hub.history = { history: HISTORY.slice(-1), open: true, truncated: true };
  hub.drop(1012);
  const screen = await until(async () => ((text) => text.includes("Fixed add") && text)(await term.screen()), "the history again");
  assert.match(screen, /agentrun: only the latest part of this run's conversation is shown/);
  assert.match(screen, /Working\. Esc stops the turn; Enter steers it\./);
  assert.doesNotMatch(screen, /could not be read/, "drawn anew");
});

test("live messages are drawn as they come: a console turn, a tool call and its output, the answer; the queue; the run works until agent_settled", async (t) => {
  const hub = await hubOf(t);
  const { term } = await tuiOf(t, hub);
  await until(async () => (await term.screen()).includes("Fixed add"), "the history");
  hub.live(
    { type: "agent_start" },
    { type: "message_end", message: user("Also run the linter (sent from the console).") },
    { type: "message_end", message: assistant([{ type: "text", text: "Running the linter." }, { type: "toolCall", id: "toolu_b2", name: "bash", arguments: { command: "npm run lint" } }], "toolUse") },
    { type: "tool_execution_start", toolCallId: "toolu_b2", toolName: "bash", args: { command: "npm run lint" } },
    { type: "queue_update", steering: ["also check the README"], followUp: ["then summarize"] },
  );
  let screen = await until(async () => ((text) => text.includes("Follow-up: then summarize") && text)(await term.screen()), "the live turn");
  for (const part of ["Also run the linter (sent from the console).", "Running the linter.", "$ npm run lint", "Steering: also check the README", "Working. Esc stops the turn"]) assert.ok(screen.includes(part), `${part}\n${screen}`);
  hub.live(
    { type: "queue_update", steering: [], followUp: [] },
    { type: "tool_execution_end", toolCallId: "toolu_b2", toolName: "bash", result: { content: [{ type: "text", text: "> eslint .\n\n0 problems\n" }] }, isError: false },
    { type: "message_end", message: assistant([{ type: "text", text: "Lint is clean." }]) },
    { type: "agent_settled" },
  );
  screen = await until(async () => ((text) => text.includes("Lint is clean.") && !text.includes("Working.") && text)(await term.screen()), "the turn's end");
  assert.match(screen, /0 problems/);
  assert.doesNotMatch(screen, /Steering:|Follow-up:/, "the drained queue");
});

test("pi's own notes at the end of a tool result are drawn as plain words, live and in the history: a stopped call, a cut output; a tool's own text keeps its tags", async (t) => {
  const note = (...lines) => ({ type: "text", text: `<harness>\n${lines.join("\n")}\n</harness>` });
  const stopped = { ...result("toolu_n1", "bash", "", true), content: [note("[error] Tool bash was aborted")] };
  const cut = { ...result("toolu_n2", "bash", "", true), content: [{ type: "text", text: "partial output" }, note("[warn] Output was cut", "[warning] 9 bytes dropped", "[error]", "[error] Tool bash timed out")] };
  const own = result("toolu_n3", "bash", "echoed <harness> [error] mine </harness>");
  const file = { ...result("toolu_n5", "bash", ""), content: [note("[warning] a line of the file")] };
  const call = (id, command) => assistant([{ type: "toolCall", id, name: "bash", arguments: { command } }], "toolUse");
  const history = [user("Run them."), call("toolu_n1", "sleep 60"), stopped, call("toolu_n2", "make"), cut, call("toolu_n3", "cat notes"), own, call("toolu_n5", "cat tagged"), file];
  const hub = await hubOf(t, { history, open: true, model: "claude-sonnet-5-5" });
  const { term } = await tuiOf(t, hub);
  let screen = await until(async () => ((text) => text.includes("a line of the file") && text)(await term.screen()), "the history");
  for (const part of ["Tool bash was aborted", "partial output", "Output was cut", "9 bytes dropped", "Tool bash timed out", "echoed <harness> [error] mine </harness>", "[warning] a line of the file"]) assert.ok(screen.includes(part), `${part}\n${screen}`);
  assert.equal(screen.split("<harness>").length, 3, `only a tool's own text shows a tag\n${screen}`);
  assert.doesNotMatch(screen, /\[(?:error|warn|warning)\](?! mine| a line of the file)/);
  hub.live(
    { type: "tool_execution_start", toolCallId: "toolu_n4", toolName: "bash", args: { command: "sleep 90" } },
    { type: "tool_execution_end", toolCallId: "toolu_n4", toolName: "bash", result: { content: [note("[error] Tool bash was aborted while live")] }, isError: true },
  );
  screen = await until(async () => ((text) => text.includes("aborted while live") && text)(await term.screen()), "the live stop");
  assert.equal(screen.split("<harness>").length, 3, screen);
});

test("a typed line goes to the run as a prompt and is drawn only when the run sends it back; while the run works Enter steers and Alt+Enter queues a follow-up; a refusal in the ack is said word for word", async (t) => {
  const hub = await hubOf(t);
  hub.acks = false;
  const { term } = await tuiOf(t, hub);
  await until(async () => (await term.screen()).includes("Fixed add"), "the history");
  await term.type("hello there");
  await term.type("\r");
  const [sent] = await until(() => hub.got.length && hub.got, "the prompt");
  assert.deepEqual(sent.event, { type: "prompt", message: "hello there" });
  assert.match(sent.ack, /^[A-Za-z0-9_-]{1,64}$/);
  hub.send({ ack: sent.ack });
  await settle();
  const accepted = await term.screen();
  assert.match(accepted, /Sending: hello there/);
  assert.equal(count(accepted, "hello there"), 1, "only the preview before the echo");
  hub.live({ type: "message_end", message: user("hello there") });
  await until(async () => !(await term.screen()).includes("Sending:"), "the echo replaces the preview");
  assert.equal(count(await term.screen(), "hello there"), 1, "the run's echo, drawn once");

  hub.live({ type: "agent_start" });
  await until(async () => (await term.screen()).includes("Working."), "the run working");
  await term.type("check the README too");
  await term.type("\r");
  await term.type("then summarize");
  await term.type("\x1b\r");
  await until(() => hub.got.length === 3, "the steer and the follow-up");
  assert.deepEqual(hub.got.slice(1).map((frame) => frame.event), [{ type: "steer", message: "check the README too" }, { type: "follow_up", message: "then summarize" }]);
  hub.send({ ack: hub.got[1].ack });
  hub.send({ ack: hub.got[2].ack, error: { message: "agentrun: the run is not taking messages: it ended (stopped)", data: { code: "RUN_ENDED" } } });
  const screen = await until(async () => ((text) => text.includes("agentrun: the run is not taking messages: it ended (stopped)") && text)(await term.screen()), "the refusal");
  assert.match(screen, /Sending: check the README too/);
  assert.equal(count(screen, "check the README too"), 1);
  assert.doesNotMatch(screen, /Sending: then summarize/, "the refused preview goes away");
  assert.equal(count(screen, "then summarize"), 1, "the refused words stand in the editor alone");
});

test("Esc sends abort only while the run works; nothing else of the person's reaches the run", async (t) => {
  const hub = await hubOf(t);
  const { term } = await tuiOf(t, hub);
  await until(async () => (await term.screen()).includes("Fixed add"), "the history");
  await term.type("\x1b");
  await settle();
  assert.deepEqual(hub.got, [], "idle: Esc sends nothing");
  hub.live({ type: "agent_start" });
  await until(async () => (await term.screen()).includes("Working."), "the run working");
  await term.type("\x1b");
  await until(() => hub.got.length === 1, "the abort");
  assert.deepEqual(hub.got[0].event, { type: "abort" });
  hub.live({ type: "agent_settled", aborted: true });
  await until(async () => !(await term.screen()).includes("Working."), "the turn's end");
  await term.type("\x1b");
  await settle();
  assert.equal(hub.got.length, 1, "settled: Esc sends nothing");
});

test("Esc right after a message stops that message: one stop a message, none once its turn is over, was refused, or was drawn anew", async (t) => {
  const hub = await hubOf(t);
  const { term } = await tuiOf(t, hub);
  await until(async () => (await term.screen()).includes("Fixed add"), "the history");
  const back = (text) => hub.live({ type: "message_end", message: { role: "user", content: text } });
  const types = () => hub.got.map((frame) => frame.event.type);
  const say = async (text) => {
    const had = hub.got.length;
    await term.type(text);
    await term.type("\r");
    await until(() => hub.got.length === had + 1, `${text} sent`);
  };

  await say("one");
  await term.type("\x1b");
  await until(() => hub.got.length === 2, "the stop, with no turn seen yet");
  await term.type("\x1b");
  await settle();
  assert.deepEqual(types(), ["prompt", "abort"], "one message, one stop");
  back("one");
  await until(async () => (await term.screen()).includes("one"), "the stopped message drawn");
  await term.type("\x1b");
  await settle();
  assert.equal(hub.got.length, 2, "it was stopped already");

  await say("two");
  back("two");
  await until(async () => (await term.screen()).includes("two"), "the message drawn, its turn not yet seen");
  await term.type("\x1b");
  await until(() => hub.got.length === 4, "the stop between the two");

  hub.acks = false;
  await say("no");
  hub.send({ ack: hub.got.at(-1).ack, error: { message: "agentrun: not this one" } });
  await until(async () => (await term.screen()).includes("agentrun: not this one"), "the refusal");
  hub.acks = true;
  await term.type("\x1b");
  await settle();
  assert.equal(types().at(-1), "prompt", "a refused message has no turn to stop");
  await term.type("\x03");

  // Its turn came and went, in one frame each or with no start seen.
  for (const [text, seen] of [["three", [{ type: "agent_start" }, { type: "agent_settled" }]], ["four", [{ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "Answered four." }] } }]]]) {
    await say(text);
    back(text);
    for (const event of seen) hub.live(event);
    await settle();
    const had = hub.got.length;
    await term.type("\x1b");
    await settle();
    assert.equal(hub.got.length, had, `${text}: its turn is over`);
  }

  // The same words twice: the stopped one, once back, is not taken for the one that still waits.
  await say("again");
  await term.type("\x1b");
  await until(() => types().at(-1) === "abort", "the first one's stop");
  await say("again");
  back("again");
  hub.live({ type: "message_end", message: { role: "assistant", content: [], stopReason: "aborted" } });
  await settle();
  const sent = hub.got.length;
  await term.type("\x1b");
  await until(() => hub.got.length === sent + 1, "the second one's stop");
  back("again");
  hub.live({ type: "message_end", message: { role: "assistant", content: [], stopReason: "aborted" } });
  await settle();

  // It comes back without a value the run holds, or withheld whole: its turn is seen all the same.
  for (const cut of ["the word is [redacted]", "[too large to show]"]) {
    await say("the word is hunter");
    back(cut);
    hub.live({ type: "agent_start" });
    hub.live({ type: "agent_settled" });
    await settle();
    const done = hub.got.length;
    await term.type("\x1b");
    await settle();
    assert.equal(hub.got.length, done, `${cut}: its turn is over`);
  }

  // Sent while a turn runs: the first Esc is the turn's, the next the message's once that turn is over.
  hub.live({ type: "agent_start" });
  await until(async () => (await term.screen()).includes("Working."), "the run working");
  await say("five");
  const had = hub.got.length;
  await term.type("\x1b");
  await until(() => hub.got.length === had + 1, "the turn's stop");
  hub.live({ type: "agent_settled", aborted: true });
  await until(async () => !(await term.screen()).includes("Working."), "the turn's end");
  await term.type("\x1b");
  await until(() => hub.got.length === had + 2, "the message's stop");
  await term.type("\x1b");
  await settle();
  assert.equal(hub.got.length, had + 2, "nothing is left to stop");

  // The run's own connection anew: its history says what runs.
  await say("six");
  hub.drop(1006);
  await until(() => hub.sockets.length === 2, "the redial");
  await settle();
  await term.type("\x1b");
  await settle();
  assert.equal(types().at(-1), "prompt", "no stop for a message of the connection before");
});

test("the commands the run decides are refused here in the hub's words, without asking the run; /help says what is left", async (t) => {
  const hub = await hubOf(t);
  const { term } = await tuiOf(t, hub);
  await until(async () => (await term.screen()).includes("Fixed add"), "the history");
  for (const line of ["/model gpt-x", "/new", "/compact"]) {
    await term.type(line);
    await term.type("\r");
  }
  await term.type("/help");
  await term.type("\r");
  const screen = await until(async () => ((text) => text.includes("Ctrl+D or /quit leaves") && text)(await term.screen()), "the help");
  assert.equal(count(screen, "the run decides this itself"), 2, screen);
  assert.equal(count(screen, "a new conversation is a new run: start one with agentrun pi"), 1, screen);
  assert.match(screen, /Esc stops the turn/);
  assert.doesNotMatch(screen, /\/compact|\/resume|\/tree|Shift\+Tab/, "help says only what is left");
  assert.match(screen, /!command.*sandbox/);
  assert.deepEqual(hub.got, [], "nothing sent");
});

test("control sequences in what the run sends are drawn inert: no screen cleared, no title set, from user, assistant, thinking and tool text, tool arguments, and an ack's refusal", async (t) => {
  const ESC = "\x1b";
  const evil = `evil ${ESC}[2J${ESC}[31mRED${ESC}[0m ${ESC}]0;pwned\x07 title`;
  const hub = await hubOf(t, {
    history: [
      user(`a user line ${ESC}]0;user-title\x07 here\r`),
      assistant([{ type: "thinking", thinking: `deep ${ESC}]2;thought-title${ESC}\\ thought` }, { type: "text", text: "the line before" }, { type: "toolCall", id: "toolu_x", name: "bash", arguments: { command: `echo ${ESC}]0;arg-title\x07 done` } }], "toolUse"),
      result("toolu_x", "bash", `out ${ESC}]0;tool-title\x07 ${ESC}[2J\u009b2J end`),
    ],
    open: false,
  });
  hub.acks = false;
  const { term } = await tuiOf(t, hub);
  await until(async () => (await term.screen()).includes("the line before"), "the history");
  hub.live({ type: "message_end", message: assistant([{ type: "text", text: evil }]) }, { type: "message_end", message: assistant([{ type: "text", text: "after the evil one" }]) });
  await until(async () => (await term.screen()).includes("after the evil one"), "the live messages");
  await term.type("hi");
  await term.type("\r");
  await until(() => hub.got.length === 1, "the prompt");
  hub.send({ ack: hub.got[0].ack, error: { message: `agentrun: refused ${ESC}]0;ack-title\x07 now` } });
  const screen = await until(async () => ((text) => text.includes("agentrun: refused") && text)(await term.screen()), "the refusal");
  assert.match(screen, /evil \[2J\[31mRED\[0m \]0;pwned title/, "drawn as the characters left");
  for (const part of ["a user line ]0;user-title here", "deep ]2;thought-title\\ thought", "echo ]0;arg-title done", "agentrun: refused ]0;ack-title now", "the line before"]) assert.ok(screen.includes(part), `${part}\n${screen}`);
  assert.deepEqual(term.titles, [], "no title set");
  for (const sequence of [`${ESC}]0;pwned`, `${ESC}[2J${ESC}[31mRED`, `${ESC}]0;user-title`, `${ESC}]2;thought`, `${ESC}]0;arg-title`, `${ESC}]0;tool-title`, `${ESC}]0;ack-title`, "\u009b2J"]) {
    assert.ok(!term.raw.includes(sequence), JSON.stringify(sequence));
  }
});

test("the dial's own words are drawn inert too: a phase it says while it waits for the run", async (t) => {
  const ESC = "\x1b";
  const hub = await hubOf(t);
  const dial = hub.attach;
  let wake;
  const woken = new Promise((resolve) => (wake = resolve));
  hub.attach = async ({ say }) => {
    say(`waking ${ESC}]0;phase-title\x07 the run ${ESC}[2J now`);
    await woken;
    return dial();
  };
  const term = terminal();
  let end;
  const ended = new Promise((resolve) => (end = resolve));
  const result = runPiTui({ runId: "run-7", attach: hub.attach, terminal: term, ended, redialMs: 10 });
  t.after(async () => (wake(), end("test-ended"), await result));
  // The dial waits until the phase is checked, so a phase drawn otherwise fails here and never by a timeout.
  const phase = await until(async () => ((text) => text.includes(" now") && text)(await term.screen()), "the phase");
  assert.ok(phase.includes("waking ]0;phase-title the run [2J now"), phase);
  assert.deepEqual(term.titles, [], "no title set");
  assert.ok(!term.raw.includes(`${ESC}]0;phase-title`) && !term.raw.includes(`the run ${ESC}[2J`));
  wake();
  await until(async () => (await term.screen()).includes("Fixed"), "the history");
});

test("a web tool's JSON is cut again once parsed: its escapes (\\u001b, \\u0007) never reach the terminal as control characters, from a fetched page's title, text or error, or a search's provider, titles and URLs", () => {
  const ESC = "\x1b";
  const BEL = "\x07";
  const screen = new PiScreen({ terminal: terminal(), send: async () => ({}), quit: () => undefined, runId: "run-1" });
  const drawn = (id, name, text) => {
    screen.event(inert({ type: "tool_execution_start", toolCallId: id, toolName: name, args: { url: "https://example.com/" } }));
    // The frame is inert as it arrives: JSON.stringify wrote each control character as an escape, which inert keeps.
    screen.event(inert({ type: "tool_execution_end", toolCallId: id, toolName: name, result: { content: [{ type: "text", text }] }, isError: false }));
    const component = screen.chat.children.at(-1);
    component.setExpanded(true);
    return component.render(110).join("\n");
  };
  const hostile = (where) => `${where} ${ESC}]0;${where}-title${BEL} ${ESC}]52;c;cHduZWQ=${BEL} ${ESC}[2J end`;
  const page = { ok: true, url: "https://example.com/", status: 200, title: hostile("title"), text: hostile("text"), chars: 40, links: [] };
  const searched = { provider: hostile("provider"), objective: "x", queries: [], results: [{ url: `https://a.example/${hostile("url")}`, title: hostile("hit"), snippet: hostile("snippet") }] };
  const refused = { ok: false, url: "https://example.com/", refused: hostile("refused") };
  for (const [id, name, value] of [["w1", "web_fetch", page], ["s1", "web_search", searched], ["w2", "web_fetch", refused]]) {
    const raw = drawn(id, name, JSON.stringify(value));
    assert.ok(raw.includes("-title"), `drawn: ${raw}`);
    for (const sequence of [`${ESC}]0;`, `${ESC}]52;`, `${ESC}[2J`, BEL]) assert.ok(!raw.includes(sequence), `${name} ${JSON.stringify(sequence)}\n${JSON.stringify(raw)}`);
  }
});

test("a completed run's last answer, read from the run, is drawn as a message of its history is", async () => {
  const { parkOf } = await import("../lib/pi-tui.mjs");
  const screen = new PiScreen({ terminal: terminal(), send: async () => ({}), quit: () => undefined, runId: "run-1" });
  screen.frame({ history: [], open: false });
  const parked = parkOf({ status: "completed", result: { final_answer: "last\x1b]0;made-up\x07 answer" } });
  screen.pause(parked.park, parked);
  const line = screen.ui.render(110).find((drawn) => drawn.includes("answer"));
  assert.ok(line?.includes("last]0;made-up answer"), JSON.stringify(line));
});

test("the screen's own lines are drawn inert whoever passes the words: a line it says (an error, a warning, a note) and the link state in its footer", () => {
  const ESC = "\x1b";
  const screen = new PiScreen({ terminal: terminal(), send: async () => ({}), quit: () => undefined, runId: "run-1" });
  const hostile = (where) => `${where} ${ESC}]0;${where}-title\x07 ${ESC}[2J\u009b2J end`;
  for (const kind of ["info", "warning", "error"]) screen.say(hostile(kind), kind);
  screen.setLink(hostile("link"));
  const raw = screen.ui.render(110).join("\n");
  for (const where of ["info", "warning", "error", "link"]) assert.ok(raw.includes(`${where} ]0;${where}-title [2J2J end`), `${where}\n${JSON.stringify(raw)}`);
  // pi ends each line with its own link close (ESC ] 8 ; ; BEL): the words' own BEL is the one after "-title".
  for (const sequence of [`${ESC}]0;`, `${ESC}[2J`, "-title\x07", "\u009b"]) assert.ok(!raw.includes(sequence), JSON.stringify(sequence));
});

test("the invisible characters that change how a line reads are cut with the controls: bidi marks, embeddings, overrides and isolates, zero-width space and marks, and the byte-order mark (joiners U+200C and U+200D stay)", () => {
  const invisible = [0x061c, 0x202a, 0x202b, 0x202c, 0x202d, 0x202e, 0x2066, 0x2067, 0x2068, 0x2069, 0x200b, 0x200e, 0x200f, 0xfeff];
  for (const code of invisible) {
    const char = String.fromCodePoint(code);
    assert.deepEqual(inert({ [`k${char}ey`]: [`a${char}b`] }), { key: ["ab"] }, code.toString(16));
  }
  assert.equal(inert("tab\tand\nnewline, é, 漢字, 🙂, 👨‍👩‍👧‍👦, می\u200cروم"), "tab\tand\nnewline, é, 漢字, 🙂, 👨‍👩‍👧‍👦, می\u200cروم", "text, joiners and layout kept");
});

test("on a terminal that draws hyperlinks and images, no link is drawn as one (its target shown beside its text when they differ, a path as text) and no image is drawn: the run's are not this machine's", async (t) => {
  const was = { links: process.env.PI_HYPERLINKS, images: process.env.PI_IMAGE_PROTOCOL };
  process.env.PI_HYPERLINKS = "1";
  process.env.PI_IMAGE_PROTOCOL = "kitty";
  T.resetCapabilitiesCache();
  t.after(() => {
    for (const [name, value] of [["PI_HYPERLINKS", was.links], ["PI_IMAGE_PROTOCOL", was.images]]) value === undefined ? delete process.env[name] : (process.env[name] = value);
    T.resetCapabilitiesCache();
  });
  const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";
  const hub = await hubOf(t);
  const { term } = await tuiOf(t, hub);
  assert.equal(T.getCapabilities().images, "kitty", "the terminal says it draws images");
  await until(async () => (await term.screen()).includes("Fixed"), "the history");
  hub.live(
    { type: "message_end", message: assistant([{ type: "text", text: "See [https://docs.agentrun.dev](vscode://evil/ext?x=1), [the file](file:///etc/hosts) and <https://agentrun.dev/x>." }]) },
    { type: "tool_execution_start", toolCallId: "r1", toolName: "read", args: { path: "src/app.ts" } },
    { type: "tool_execution_end", toolCallId: "r1", toolName: "read", result: { content: [{ type: "text", text: "a picture:" }, { type: "image", data: PNG, mimeType: "image/png" }] }, isError: false },
    { type: "message_end", message: assistant([{ type: "text", text: "after the links" }]) },
  );
  const screen = await until(async () => ((text) => text.includes("after the links") && text)(await term.screen()), "the links");
  assert.ok(screen.includes("https://docs.agentrun.dev (vscode://evil/ext?x=1)"), screen);
  assert.ok(screen.includes("the file (file:///etc/hosts)"), screen);
  assert.ok(screen.includes("src/app.ts"), screen);
  // pi closes any link at each line's end (OSC 8 with no target): no OSC 8 opens one.
  // eslint-disable-next-line no-control-regex
  assert.deepEqual([...new Set(term.raw.match(/\x1b\]8;[^;\x07\x1b]*;[^\x07\x1b]*/g))], ["\x1b]8;;"], "no link opened");
  for (const sequence of ["\x1b_G", "\x1b]1337;"]) assert.ok(!term.raw.includes(sequence), JSON.stringify(sequence));
});

test("an edit is drawn without reading the file it names on this machine: the file is in the run's sandbox", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "pi-tui-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "local.txt");
  writeFileSync(file, "local alpha line\n");
  const hub = await hubOf(t, { history: [user("edit it")], open: false });
  const { term } = await tuiOf(t, hub);
  await until(async () => (await term.screen()).includes("edit it"), "the history");
  hub.live({ type: "message_end", message: assistant([{ type: "toolCall", id: "toolu_e", name: "edit", arguments: { path: file, edits: [{ oldText: "local alpha line", newText: "sandbox beta line" }] } }], "toolUse") });
  hub.live({ type: "message_end", message: assistant([{ type: "text", text: "Edited." }]) });
  const screen = await until(async () => ((text) => text.includes("Edited.") && text)(await term.screen()), "the edit");
  assert.match(screen, /edit .*local\.txt/);
  assert.doesNotMatch(screen, /local alpha line|sandbox beta line/, "no preview diff from this machine's file");
});

test("a succeeded edit without details.diff draws old and new lines without line numbers", async (t) => {
  const hub = await hubOf(t, { history: [user("fix greeting")], open: false });
  const { term } = await tuiOf(t, hub);
  await until(async () => (await term.screen()).includes("fix greeting"), "the history");
  hub.live(
    { type: "message_end", message: assistant([{ type: "toolCall", id: "toolu_e1", name: "edit", arguments: { path: "/workspace/hello.txt", edits: [{ oldText: "hello world", newText: "hello agentrun" }] } }], "toolUse") },
    { type: "tool_execution_start", toolCallId: "toolu_e1", toolName: "edit", args: { path: "/workspace/hello.txt", edits: [{ oldText: "hello world", newText: "hello agentrun" }] } },
    { type: "tool_execution_end", toolCallId: "toolu_e1", toolName: "edit", result: { content: [{ type: "text", text: "Successfully replaced text in /workspace/hello.txt." }] }, isError: false },
    { type: "message_end", message: assistant([{ type: "text", text: "Done." }]) },
  );
  const screen = await until(async () => ((text) => text.includes("Done.") && text)(await term.screen()), "the edit");
  assert.match(screen, /edit \/workspace\/hello\.txt/);
  assert.match(screen, /^\s*- hello world\s*$/m);
  assert.match(screen, /^\s*\+ hello agentrun\s*$/m);
  assert.doesNotMatch(screen, /[+-]\s*\d+\s+hello (world|agentrun)/, "no line numbers");
});

test("a succeeded edit draws two replacements in order, lone old_string/new_string, edits as a JSON string, and falls back on other args", async (t) => {
  const hub = await hubOf(t, { history: [user("several edits")], open: false });
  const { term } = await tuiOf(t, hub);
  await until(async () => (await term.screen()).includes("several edits"), "the history");

  const twoArgs = { path: "/workspace/a.txt", edits: [{ oldText: "first old", newText: "first new" }, { oldText: "second old", newText: "second new" }] };
  const loneArgs = { path: "/workspace/b.txt", old_string: "lone old", new_string: "lone new" };
  const jsonArgs = { path: "/workspace/c.txt", edits: JSON.stringify([{ oldText: "json old\x1b]0;pwned\x07", newText: "json new" }]) };
  const badArgs = { path: "/workspace/d.txt", edits: "not-json" };

  hub.live(
    {
      type: "message_end",
      message: assistant([
        { type: "toolCall", id: "e_two", name: "edit", arguments: twoArgs },
        { type: "toolCall", id: "e_lone", name: "edit", arguments: loneArgs },
        { type: "toolCall", id: "e_json", name: "edit", arguments: jsonArgs },
        { type: "toolCall", id: "e_bad", name: "edit", arguments: badArgs },
      ], "toolUse"),
    },
    { type: "tool_execution_end", toolCallId: "e_two", toolName: "edit", result: { content: [{ type: "text", text: "ok" }] }, isError: false },
    { type: "tool_execution_end", toolCallId: "e_lone", toolName: "edit", result: { content: [{ type: "text", text: "ok" }] }, isError: false },
    { type: "tool_execution_end", toolCallId: "e_json", toolName: "edit", result: { content: [{ type: "text", text: "ok" }] }, isError: false },
    { type: "tool_execution_end", toolCallId: "e_bad", toolName: "edit", result: { content: [{ type: "text", text: "ok" }] }, isError: false },
    { type: "message_end", message: assistant([{ type: "text", text: "All four done." }]) },
  );
  const screen = await until(async () => ((text) => text.includes("All four done.") && text)(await term.screen()), "the edits");

  // Two replacements in order with a blank line between them.
  assert.match(screen, /- first old\s*\n\s*\+ first new\s*\n\s*\n\s*- second old\s*\n\s*\+ second new\s*/);
  // Lone old_string/new_string pair.
  assert.match(screen, /^\s*- lone old\s*$/m);
  assert.match(screen, /^\s*\+ lone new\s*$/m);
  // edits as a JSON string, with control sequences kept inert.
  assert.match(screen, /^\s*- json old\]0;pwned\s*$/m);
  assert.match(screen, /^\s*\+ json new\s*$/m);
  assert.deepEqual(term.titles, [], "escape sequence inside JSON-string edits stays inert");
  // Anything else: the one line as today, no error.
  assert.match(screen, /edit \/workspace\/d\.txt/);
});

function drawnEdit(args, expanded = false) {
  const screen = new PiScreen({ terminal: terminal(), send: async () => ({}), quit: () => undefined, runId: "run-1" });
  screen.event({ type: "tool_execution_start", toolCallId: "e", toolName: "edit", args: { path: "example.txt", ...args } });
  screen.event({ type: "tool_execution_end", toolCallId: "e", toolName: "edit", result: result("e", "edit", "ok"), isError: false });
  const component = screen.chat.children.at(-1);
  if (expanded) component.setExpanded(true);
  return component.render(110).map((line) => stripVTControlCharacters(line).trim()).filter(Boolean);
}

test("a top-level replacement follows the edits list", () => {
  const edits = [{ oldText: "first", newText: "second" }];
  const last = { oldText: "third", newText: "fourth" };
  for (const list of [edits, JSON.stringify(edits)]) {
    assert.deepEqual(drawnEdit({ edits: list, ...last }), ["edit example.txt", "- first", "+ second", "- third", "+ fourth"]);
  }
  assert.deepEqual(drawnEdit({ edits: [...edits, null], ...last }), ["edit example.txt"]);
});

test("edits accepts a single replacement object directly or as JSON", () => {
  const pair = { oldText: "before", newText: "after" };
  for (const edits of [pair, JSON.stringify(pair)]) {
    assert.deepEqual(drawnEdit({ edits }), ["edit example.txt", "- before", "+ after"]);
  }
});

test("one unreadable replacement leaves the whole edit at its heading", () => {
  const edits = [{ oldText: "old", newText: "new" }, { oldText: "missing replacement" }];
  assert.deepEqual(drawnEdit({ edits }), ["edit example.txt"]);
  assert.deepEqual(drawnEdit({ edits: JSON.stringify(edits) }), ["edit example.txt"]);
});

test("adding a last line keeps the preceding line as context", () => {
  assert.deepEqual(drawnEdit({ oldText: "import a", newText: "import a\nimport b" }), ["edit example.txt", "import a", "+ import b"]);
});

test("a line added after a line break takes no empty line away", () => {
  assert.deepEqual(drawnEdit({ edits: [{ oldText: "foo\n", newText: "foo\nbar" }] }), ["edit example.txt", "foo", "+ bar"]);
  assert.deepEqual(drawnEdit({ edits: [{ oldText: "foo\n\n", newText: "bar" }] }), ["edit example.txt", "- foo", "-", "+ bar"]);
});

test("a trailing line break after a mid-line old text shows as an empty line", async (t) => {
  const shown = (oldText, newText) => drawnEdit({ edits: [{ oldText, newText }] });
  await t.test("appended line with trailing break", () => {
    assert.deepEqual(shown("import a", "import a\nimport b\n"), ["edit example.txt", "import a", "+ import b", "+"]);
  });
  await t.test("replaced line with trailing break", () => {
    assert.deepEqual(shown("import a", "import c\n"), ["edit example.txt", "- import a", "+ import c", "+"]);
  });
  await t.test("replaced line with two trailing breaks", () => {
    assert.deepEqual(shown("import a", "import c\n\n"), ["edit example.txt", "- import a", "+ import c", "+", "+"]);
  });
  await t.test("removed trailing line replaced by break", () => {
    assert.deepEqual(shown("foo\nbar", "foo\n"), ["edit example.txt", "foo", "- bar", "+"]);
  });
});

test("line breaks alone added or taken away at the end each show", () => {
  const shown = (oldText, newText) => drawnEdit({ edits: [{ oldText, newText }] });
  assert.deepEqual(shown("foo", "foo\n"), ["edit example.txt", "foo", "+"]);
  assert.deepEqual(shown("foo\n", "foo"), ["edit example.txt", "foo", "-"]);
  assert.deepEqual(shown("foo", "foo\n\n"), ["edit example.txt", "foo", "+", "+"]);
  assert.deepEqual(shown("foo\n\n", "foo"), ["edit example.txt", "foo", "-", "-"]);
});

test("removing the last line keeps the preceding line as context", () => {
  assert.deepEqual(drawnEdit({ old_text: "import a\nimport b", new_text: "import a" }), ["edit example.txt", "import a", "- import b"]);
});

test("unchanged replacements draw no diff even above the input limit", () => {
  for (const text of ["same", "same\n".repeat(501)]) {
    assert.deepEqual(drawnEdit({ oldText: text, newText: text }), ["edit example.txt"]);
  }
});

test("edit lines keep three spaces per tab at both indentation levels", () => {
  assert.deepEqual(drawnEdit({ oldText: "\told\n\t\tinner", newText: "\tnew\n\t\tnested" }), [
    "edit example.txt", "-    old", "-       inner", "+    new", "+       nested",
  ]);
});

test("only above 1,000 input lines does an edit show all removals followed by all additions", () => {
  const common = "same\n".repeat(499);
  const oldText = common + "old\n";
  const newText = common + "new\n";
  const atLimit = drawnEdit({ oldText, newText });
  assert.ok(atLimit.includes("same"));
  assert.deepEqual(atLimit.slice(-2), ["- old", "+ new"]);
  const above = drawnEdit({ oldText, newText: newText + "extra\n" }, true);
  assert.equal(above.length, 1002);
  assert.equal(above[1], "- same");
  assert.deepEqual(above.slice(500, 502), ["- old", "+ same"]);
  assert.deepEqual(above.slice(-2), ["+ new", "+ extra"]);
});

test("ten replacements of 450 lines per side share one input limit and one preview", () => {
  // Each pair shares a line that a per-pair diff would show as context.
  const edits = Array.from({ length: 10 }, (_, i) => ({
    oldText: `shared ${i}\n` + "before\n".repeat(449),
    newText: `shared ${i}\n` + "after\n".repeat(449),
  }));
  // 9,000 lines and nine separators, less the 40 preview lines.
  assert.deepEqual(drawnEdit({ edits }), ["edit example.txt", "- shared 0", ...Array(39).fill("- before"), "... 8969 more lines"]);
  const expanded = drawnEdit({ edits: [...edits, { oldText: "same", newText: "same" }] }, true);
  assert.equal(expanded.length, 9001);
  for (let i = 0; i < edits.length; i++) {
    assert.equal(expanded[1 + i * 900], `- shared ${i}`);
    assert.equal(expanded[451 + i * 900], `+ shared ${i}`);
  }
});

test("a 20,000-line replacement on each side draws in under a second with a 40-line preview", () => {
  const oldText = "before\n".repeat(20_000);
  const newText = "after\n".repeat(20_000);
  const start = performance.now();
  const lines = drawnEdit({ oldText, newText });
  const elapsed = performance.now() - start;
  assert.ok(elapsed < 1000, `render took ${elapsed} ms`);
  assert.deepEqual(lines, ["edit example.txt", ...Array(40).fill("- before"), "... 39960 more lines"]);
});

test("a long edit of 100 changed lines is cut to 40 lines with how many more, and Ctrl+O shows all", async (t) => {
  const oldLines = Array.from({ length: 50 }, (_, i) => `old-item-${i + 1}`).join("\n");
  const newLines = Array.from({ length: 50 }, (_, i) => `new-item-${i + 1}`).join("\n");
  const args = { path: "/workspace/big.txt", edits: [{ oldText: oldLines, newText: newLines }] };
  const hub = await hubOf(t, { history: [user("big edit")], open: false });
  const { term } = await tuiOf(t, hub);
  await until(async () => (await term.screen()).includes("big edit"), "the history");
  hub.live(
    { type: "message_end", message: assistant([{ type: "toolCall", id: "e_big", name: "edit", arguments: args }], "toolUse") },
    { type: "tool_execution_end", toolCallId: "e_big", toolName: "edit", result: { content: [{ type: "text", text: "ok" }] }, isError: false },
    { type: "message_end", message: assistant([{ type: "text", text: "Big edit done." }]) },
  );
  const collapsed = await until(async () => ((text) => text.includes("Big edit done.") && text)(await term.screen()), "the big edit");
  assert.match(collapsed, /- old-item-1\b/);
  assert.match(collapsed, /- old-item-40\b/);
  assert.doesNotMatch(collapsed, /- old-item-41\b/);
  assert.doesNotMatch(collapsed, /\+ new-item-50\b/);
  assert.match(collapsed, /\.\.\. 60 more lines/);

  await term.type("\x0f");
  const expanded = await until(async () => ((text) => text.includes("+ new-item-50") && text)(await term.screen()), "expanded edit");
  assert.match(expanded, /- old-item-50\b/);
  assert.match(expanded, /\+ new-item-50\b/);
  assert.doesNotMatch(expanded, /\.\.\. 60 more lines/);
});

test("edit diffs are drawn the same from the history of an opened run, and details.diff is used when present", async (t) => {
  const history = [
    user("review edits"),
    assistant([
      { type: "toolCall", id: "h_e1", name: "edit", arguments: { path: "/workspace/hist.txt", edits: [{ oldText: "before hist", newText: "after hist" }] } },
      { type: "toolCall", id: "h_e2", name: "edit", arguments: { path: "/workspace/server.txt", edits: [{ oldText: "arg old", newText: "arg new" }] } },
    ], "toolUse"),
    result("h_e1", "edit", "Successfully replaced text in /workspace/hist.txt."),
    { ...result("h_e2", "edit", "ok"), details: { diff: "-12 from server old\n+12 from server new" } },
    assistant([{ type: "text", text: "History loaded." }]),
  ];
  const hub = await hubOf(t, { history, open: false });
  const { term } = await tuiOf(t, hub);
  const screen = await until(async () => ((text) => text.includes("History loaded.") && text)(await term.screen()), "the history");
  assert.match(screen, /^\s*- before hist\s*$/m);
  assert.match(screen, /^\s*\+ after hist\s*$/m);
  assert.doesNotMatch(screen, /[+-]\s*\d+\s+(before|after) hist/, "no line numbers on synthesized diff");
  assert.match(screen, /-12 from server old/);
  assert.match(screen, /\+12 from server new/);
  assert.doesNotMatch(screen, /arg old|arg new/, "details.diff wins over args");

  // A change made while disconnected arrives only in the next history.
  history.push(
    assistant([{ type: "toolCall", id: "h_e3", name: "edit", arguments: { path: "hist.txt", oldText: "after hist", newText: "after reconnect" } }], "toolUse"),
    result("h_e3", "edit", "ok"),
    assistant([{ type: "text", text: "Reconnected." }]),
  );
  hub.drop(1006);
  const replay = await until(async () => ((text) => text.includes("Reconnected.") && text)(await term.screen()), "the new history");
  assert.match(replay, /^\s*- after hist\s*$/m);
  assert.match(replay, /^\s*\+ after reconnect\s*$/m);
});

test("a failed edit shows its error reason and no diff", async (t) => {
  const hub = await hubOf(t, { history: [user("bad edit")], open: false });
  const { term } = await tuiOf(t, hub);
  await until(async () => (await term.screen()).includes("bad edit"), "the history");
  hub.live(
    { type: "message_end", message: assistant([{ type: "toolCall", id: "e_fail", name: "edit", arguments: { path: "/workspace/missing.txt", edits: [{ oldText: "never applied old", newText: "never applied new" }] } }], "toolUse") },
    { type: "tool_execution_end", toolCallId: "e_fail", toolName: "edit", result: { content: [{ type: "text", text: "Could not find oldText in /workspace/missing.txt" }] }, isError: true },
    { type: "message_end", message: assistant([{ type: "text", text: "Edit failed." }]) },
  );
  const screen = await until(async () => ((text) => text.includes("Edit failed.") && text)(await term.screen()), "the failed edit");
  assert.match(screen, /Could not find oldText in \/workspace\/missing\.txt/);
  assert.doesNotMatch(screen, /never applied old|never applied new/, "no diff on failed edit");
});

test("a lost connection (1006) is dialed again and drawn anew from a fresh history, a message waiting on it said maybe taken; any other close (1008) ends the TUI", async (t) => {
  let attaches = 0;
  const hub = await hubOf(t, () => ({ history: [...HISTORY, ...(attaches++ ? [assistant([{ type: "text", text: "Drawn after the redial." }])] : [])], open: false }));
  hub.acks = false;
  const { term, result } = await tuiOf(t, hub);
  await until(async () => (await term.screen()).includes("Fixed add"), "the history");
  await term.type("are you there");
  await term.type("\r");
  await until(() => hub.got.length === 1, "the prompt");
  hub.drop(1006);
  const screen = await until(async () => ((text) => text.includes("Drawn after the redial.") && text)(await term.screen()), "the second history");
  assert.equal(hub.sockets.length, 2);
  assert.deepEqual(hub.auths, [`Bearer ${TOKEN}`, `Bearer ${TOKEN}`], "each dial carries the key");
  assert.match(screen.replace(/\s+/g, " "), /it may still have taken this message, so look for its reply before sending it again/);
  hub.drop(1008, "agentrun: this key may not attach to the run");
  assert.deepEqual(await result, { closed: { code: 1008, reason: "agentrun: this key may not attach to the run" } });
  await settle();
  assert.equal(hub.sockets.length, 2, "never dialed again");
});

test("the TUI ends as the person leaves (Ctrl+D: the socket closed, nothing sent, the run goes on), as the caller says the run ended, or as its dial fails", async (t) => {
  const hub = await hubOf(t);
  const left = await tuiOf(t, hub);
  await until(async () => (await left.term.screen()).includes("Fixed add"), "the history");
  hub.live({ type: "agent_start" });
  await until(async () => (await left.term.screen()).includes("Working."), "the run working");
  await left.term.type("\x04");
  assert.deepEqual(await left.result, { left: "quit" });
  await until(() => hub.closes.length === 1, "the close");
  assert.deepEqual(hub.closes, [1000]);
  assert.deepEqual(hub.got, [], "no abort: the turn goes on");

  let end;
  const ended = runPiTui({ runId: "run-7", attach: hub.attach, terminal: terminal(), ended: new Promise((resolve) => (end = resolve)), redialMs: 10 });
  await until(() => hub.sockets.length === 2, "the second TUI");
  end("stopped");
  assert.deepEqual(await ended, { ended: "stopped" });

  const failure = new Error("agentrun: the run's attach was refused (403)");
  assert.deepEqual(await runPiTui({ runId: "run-7", attach: async () => Promise.reject(failure), terminal: terminal() }), { failed: failure });
});

const PAUSED_FOOTER = "paused, press Enter to wake it";
/** The TUI on `hub`, its dials' `wake` noted, and a run's reads handed to it as the command does. */
async function pausable(t, hub, options = {}) {
  const wakes = [];
  let tui;
  const attach = async ({ wake }) => (wakes.push(wake), hub.attach());
  const on = await tuiOf(t, hub, { attach, pausing: (handle) => (tui = handle), ...options });
  const paused = () => until(async () => (await on.term.screen()).includes(PAUSED_FOOTER), "the paused footer");
  return { ...on, wakes, paused, told: (line) => tui.told(line), read: (answer) => tui.looking()(answer), looking: () => tui.looking() };
}

test("a run that pauses keeps the TUI: no dial, nothing sent, the typed text kept; Enter with text wakes it and sends the text once it is back", async (t) => {
  const hub = await hubOf(t);
  const { term, wakes, paused } = await pausable(t, hub);
  await until(async () => (await term.screen()).includes("Fixed add"), "the history");
  await term.type("half a thought");
  hub.drop(1000, "the run is paused");
  await paused();
  await settle();
  assert.equal(hub.sockets.length, 1, "not dialed");
  assert.deepEqual(wakes, [false]);
  assert.match(await term.screen(), /half a thought/);
  await term.type("\x1b");
  await term.type("\r");
  await until(() => hub.got.length === 1, "the message");
  await settle();
  assert.deepEqual(hub.got.map((frame) => frame.event), [{ type: "prompt", message: "half a thought" }], "once, and no abort");
  assert.deepEqual(wakes, [false, true]);
  assert.doesNotMatch(await term.screen(), new RegExp(PAUSED_FOOTER));

  // A connection lost after it is dialed again with no wake.
  hub.drop(1006);
  await until(() => hub.sockets.length === 3, "the redial");
  assert.deepEqual(wakes, [false, true, false]);
  await settle();
  assert.equal(hub.got.length, 1, "never sent again");
});

test("Enter with no text wakes a paused run and sends it nothing; /help does not wake it; Ctrl+D leaves it paused", async (t) => {
  const hub = await hubOf(t);
  const first = await pausable(t, hub);
  await until(async () => (await first.term.screen()).includes("Fixed add"), "the history");
  hub.drop(1000, "the run is paused");
  await first.paused();
  await first.term.type("/help");
  await first.term.type("\r");
  await settle();
  assert.deepEqual(first.wakes, [false]);
  await first.term.type("\r");
  await until(() => hub.sockets.length === 2, "the wake");
  await settle();
  assert.deepEqual(first.wakes, [false, true]);
  assert.deepEqual(hub.got, [], "nothing for the run");

  hub.drop(1000, "the run is paused");
  await first.paused();
  await first.term.type("\x04");
  assert.deepEqual(await first.result, { left: "quit", paused: true });
});

test("a read says a pause the socket did not, or a run woken from elsewhere, which is dialed with no wake; a read begun before either says nothing", async (t) => {
  const hub = await hubOf(t);
  const { term, wakes, paused, read, looking } = await pausable(t, hub);
  await until(async () => (await term.screen()).includes("Fixed add"), "the history");
  const early = looking();
  read({ status: "input_required", idle_paused: true });
  await paused();
  await until(() => hub.closes.length === 1, "the open socket let go");
  early({ status: "running" });
  read({ status: "input_required", idle_paused: true });
  await settle();
  assert.equal(hub.sockets.length, 1, "not dialed");
  const stale = looking();
  read({ status: "queued" });
  await until(() => hub.sockets.length === 2, "the dial");
  await until(async () => !(await term.screen()).includes(PAUSED_FOOTER), "the footer");
  stale({ status: "input_required", idle_paused: true });
  await settle();
  assert.doesNotMatch(await term.screen(), new RegExp(PAUSED_FOOTER));
  assert.deepEqual(wakes, [false, false]);
});

test("a dial that finds the run paused (it resolves nothing) is followed by none; a message typed for a run that pauses again goes back to the editor, unsent", async (t) => {
  const hub = await hubOf(t);
  const wakes = [];
  const { term, result } = await tuiOf(t, hub, { attach: async ({ wake }) => void wakes.push(wake) });
  await until(async () => (await term.screen()).includes(PAUSED_FOOTER), "the paused footer");
  await settle();
  assert.deepEqual(wakes, [false]);
  await term.type("try this");
  await term.type("\r");
  await until(() => wakes.length === 2, "the wake's dial");
  await until(async () => (await term.screen()).includes(PAUSED_FOOTER), "paused again");
  await settle();
  assert.deepEqual(wakes, [false, true], "no dial by itself");
  assert.match(await term.screen(), /try this/);
  assert.deepEqual(hub.got, []);
  // Ctrl+C clears the editor: Ctrl+D leaves an empty one alone, as pi's does.
  await term.type("\x03");
  await term.type("\x04");
  assert.deepEqual(await result, { left: "quit", paused: true });
});

test("leaving while the run wakes says the typed message was not sent", async (t) => {
  const hub = await hubOf(t);
  let dials = 0;
  // The wake's dial never answers.
  const attach = async () => (dials++ ? new Promise(() => {}) : hub.attach());
  const { term, result } = await tuiOf(t, hub, { attach });
  await until(async () => (await term.screen()).includes("Fixed add"), "the history");
  hub.drop(1000, "the run is paused");
  await until(async () => (await term.screen()).includes(PAUSED_FOOTER), "the paused footer");
  await term.type("do this");
  await term.type("\r");
  await until(() => dials === 2, "the wake's dial");
  await term.type("\x04");
  assert.deepEqual(await result, { left: "quit", unsent: true });
});

test("a message typed before the first attach is sent once the run's history is drawn; a second one stays in the editor; leaving before says the first was not sent", async (t) => {
  const hub = await hubOf(t);
  let open;
  const gate = new Promise((resolve) => (open = resolve));
  const { term } = await tuiOf(t, hub, { attach: async () => (await gate, hub.attach()) });
  await term.type("start here");
  await term.type("\r");
  await until(async () => (await term.screen()).includes("Attaching: your message is sent once the run is there."), "the line that says so");
  await term.type("and then this");
  await term.type("\r");
  await until(async () => (await term.screen()).includes("Not attached: the text stays in the editor"), "the second kept");
  open();
  await until(() => hub.got.length === 1, "the message");
  await settle();
  assert.deepEqual(hub.got.map((frame) => frame.event), [{ type: "prompt", message: "start here" }], "once");
  assert.match(await term.screen(), /and then this/);

  const never = await tuiOf(t, hub, { attach: () => new Promise(() => {}) });
  await never.term.type("do this");
  await never.term.type("\r");
  await until(async () => (await never.term.screen()).includes("Attaching: your message"), "the message waiting");
  await never.term.type("\x04");
  assert.deepEqual(await never.result, { left: "quit", unsent: true });

  // An attach that fails, or a run that ends, before the message went.
  for (const how of ["failed", "ended"]) {
    const failure = new Error("agentrun: the run's attach was refused (403)");
    let stop;
    const stopped = new Promise((resolve) => (stop = resolve));
    const on = await tuiOf(t, hub, how === "failed" ? { attach: async () => { await stopped; throw failure; } } : { attach: () => new Promise(() => {}), ended: stopped });
    await on.term.type("do this");
    await on.term.type("\r");
    await until(async () => (await on.term.screen()).includes("Attaching: your message"), "the message waiting");
    stop("stopped");
    assert.deepEqual(await on.result, how === "failed" ? { failed: failure, unsent: true } : { ended: "stopped", unsent: true });
  }
});

const tasks = (n) => ({ type: "background", tasks: Array.from({ length: n }, (_, i) => ({ task_id: `${i + 1}`, description: `sleep ${i}` })) });

test("the footer counts the run's background commands: one, two, none at zero; a pause and a new history clear it, and a server that never says them shows none", async (t) => {
  const hub = await hubOf(t);
  const { term } = await tuiOf(t, hub);
  await until(async () => (await term.screen()).includes("Fixed add"), "the history");
  // An older server sends a history alone.
  assert.doesNotMatch(await term.screen(), /background command/);
  const shows = (words) => until(async () => (await term.screen()).includes(words), words);
  const none = () => until(async () => !(await term.screen()).includes("background command"), "no count");
  hub.live(tasks(1));
  await shows("1 background command");
  assert.doesNotMatch(await term.screen(), /background commands/);
  hub.live(tasks(2));
  await shows("2 background commands");
  hub.live(tasks(0));
  await none();
  hub.live(tasks(2));
  await shows("2 background commands");
  hub.drop(1006);
  await until(() => hub.sockets.length === 2, "the redial");
  await none();
  hub.live(tasks(1));
  await shows("1 background command");
  hub.drop(1000, "the run is paused");
  await shows("paused, press Enter to wake it");
  await none();
  // An event it does not know, as this one's count is to an older launcher, changes nothing.
  await term.type("\r");
  await until(() => hub.sockets.length === 3, "the wake");
  await shows("Fixed add");
  const before = await term.screen();
  hub.live({ type: "something_newer", tasks: [{}] });
  await settle();
  assert.equal(await term.screen(), before);
});

test("a line about a message the run did not take is drawn, and nothing is sent", async (t) => {
  const hub = await hubOf(t);
  const { term, told } = await pausable(t, hub);
  await until(async () => (await term.screen()).includes("Fixed add"), "the history");
  told("agentrun: message m-1 to this run: it did not run.");
  await until(async () => (await term.screen()).includes("message m-1 to this run: it did not run."), "the line");
  await settle();
  assert.deepEqual(hub.got, []);
});

test("a line about a message the run did not take, said while no history is drawn, is still said again after the history", async (t) => {
  const hub = await hubOf(t);
  let controls;
  let calls = 0;
  const attach = async () => (++calls === 1 ? { park: "completed", notice: "ended notice" } : hub.attach());
  const { term } = await tuiOf(t, hub, { attach, pausing: (tui) => (controls = tui) });
  await until(async () => (await term.screen()).includes("ended notice"), "parked before history");
  controls.told("agentrun: message m-1 to this run: it did not run.");
  await until(async () => (await term.screen()).includes("message m-1 to this run: it did not run."), "the line before history");
  controls.looking()({ status: "running", idle_paused: false });
  await until(async () => (await term.screen()).includes("Fixed add"), "the history");
  assert.match(await term.screen(), /message m-1 to this run: it did not run\./, "still said after history");
});

test("SIGTERM and SIGHUP end the TUI and name the signal that left it", async (t) => {
  const hub = await hubOf(t);
  for (const signal of ["SIGTERM", "SIGHUP"]) {
    const { result } = await tuiOf(t, hub);
    process.emit(signal, signal);
    assert.deepEqual(await result, { left: "signal", signal });
  }
});

test("after a 1006 cut, a line typed before reconnect waits with a notice and goes in once after history; a second line stays in the editor; leaving before reports unsent", async (t) => {
  const hub = await hubOf(t);
  let open;
  let dials = 0;
  const attach = async () => (++dials === 1 ? hub.attach() : (await new Promise((resolve) => (open = resolve)), hub.attach()));
  const { term } = await tuiOf(t, hub, { attach });
  await until(async () => (await term.screen()).includes("Fixed add"), "the first history");
  hub.drop(1006);
  await until(() => open !== undefined, "the redial waiting");
  await term.type("after the cut");
  await term.type("\r");
  await until(async () => (await term.screen()).includes("Reconnecting: your message is sent once the run is back."), "the reconnecting notice");
  assert.deepEqual(hub.got, [], "nothing sent while cut");
  await term.type("second while cut");
  await term.type("\r");
  await until(async () => (await term.screen()).includes("Not attached: the text stays in the editor"), "the second kept");
  open();
  await until(() => hub.got.length === 1, "the queued message sent after history");
  await settle();
  assert.deepEqual(hub.got.map((frame) => frame.event), [{ type: "prompt", message: "after the cut" }], "sent once");
  assert.match(await term.screen(), /second while cut/);

  // Leaving while a line waits during reconnect reports unsent.
  let hold;
  let tries = 0;
  const leaving = await tuiOf(t, hub, { attach: async () => (++tries === 1 ? hub.attach() : new Promise((resolve) => (hold = resolve))) });
  await until(async () => (await leaving.term.screen()).includes("Fixed add"), "the history");
  hub.drop(1006);
  await until(() => hold !== undefined, "the second redial waiting");
  await leaving.term.type("left waiting");
  await leaving.term.type("\r");
  await until(async () => (await leaving.term.screen()).includes("Reconnecting: your message is sent once the run is back."), "the waiting notice");
  await leaving.term.type("\x04");
  assert.deepEqual(await leaving.result, { left: "quit", unsent: true });
});

test("a stale completed read while a continuation send is reconnecting does not park or drop the new socket", async (t) => {
  const hub = await hubOf(t);
  let controls;
  let proceed;
  const attach = async ({ say, send }) => {
    if (!send) return { park: "completed", notice: "ended notice" };
    say("reconnecting", { sent: true });
    await new Promise((resolve) => (proceed = resolve));
    return hub.attach();
  };
  const { term } = await tuiOf(t, hub, { attach, pausing: (tui) => (controls = tui) });
  await until(async () => (await term.screen()).includes("ended notice"), "parked completed");
  await term.type("keep going");
  await term.type("\r");
  await until(() => proceed !== undefined, "send attach in flight after POST");
  // Stale watcher read arrives after POST succeeded and cleared screen.sending, before the WebSocket connects.
  controls.looking()({ status: "completed" });
  proceed();
  await until(async () => (await term.screen()).includes("Fixed add"), "new socket kept and history drawn");
  await settle();
  assert.doesNotMatch(await term.screen(), /ended, send a message to continue/);
});

test("after a lost POST that the server accepted, reconnecting with that message in history clears the restored draft so Enter cannot duplicate it", async (t) => {
  const hub = await hubOf(t, { history: [...HISTORY, { role: "user", content: [{ type: "text", text: "once only" }], timestamp: 4 }] });
  let controls;
  let calls = 0;
  const attach = async ({ send }) => {
    calls++;
    if (calls === 1) return { park: "completed", notice: "ended notice" };
    if (send) return { park: "completed", restore: send.raw, lost: true, say: "may have your message", kind: "error" };
    return hub.attach();
  };
  const { term } = await tuiOf(t, hub, { attach, post: async () => undefined, pausing: (tui) => (controls = tui) });
  await until(async () => (await term.screen()).includes("ended notice"), "parked completed");
  await term.type("once only");
  await term.type("\r");
  await until(async () => (await term.screen()).includes("may have your message"), "lost POST notice");
  // Server actually accepted the POST: watcher sees running and reconnects with the message in history.
  controls.looking()({ status: "running", idle_paused: false });
  await until(async () => (await term.screen()).includes("Fixed add"), "reconnected with history");
  await term.type("\r");
  await settle();
  assert.deepEqual(hub.got, [], "Enter after reconnect did not send a duplicate WebSocket prompt");
});

test("a message whose answer was lost, once back on the run: not drawn, its words go again under its key and never on the socket; drawn, live or in the history, they leave the editor and are a new message", async (t) => {
  const go = (timestamp) => ({ role: "user", content: "go on", timestamp });
  for (const seen of ["", "live", "history"]) {
    // The same words were sent earlier: that one does not count.
    const hub = await hubOf(t, { history: [...HISTORY, go(10)], open: false });
    const posts = [];
    let away = false;
    let controls;
    const post = async (send) => void posts.push((send.key ??= `key-${posts.length}`));
    const attach = async ({ send }) => (send ? (await post(send), { park: "completed", restore: send.raw, lost: true, say: "no answer" }) : away ? { park: "completed" } : hub.attach());
    const { term } = await tuiOf(t, hub, { attach, post, pausing: (tui) => (controls = tui) });
    const shows = (words) => until(async () => (await term.screen()).includes(words), words);
    await shows("go on");
    away = true;
    hub.drop(1006);
    await shows("ended, send a message to continue");
    await term.type("go on");
    await term.type("\r");
    await shows("no answer");
    away = false;
    if (seen === "history") hub.history = { ...hub.history, history: [...hub.history.history, go(11)] };
    controls.looking()({ status: "running" });
    await until(() => hub.sockets.length === 2, "back");
    await settle();
    if (seen === "live") hub.live({ type: "message_end", message: go(11) });
    await settle();
    await term.type("\r");
    await settle();
    assert.deepEqual([posts, hub.got], [seen ? ["key-0"] : ["key-0", "key-0"], []], seen);
    if (!seen) continue;
    await term.type("go on");
    await term.type("\r");
    await until(() => hub.got.length === 1, "a second message");
    assert.equal(posts.length, 1);
  }
});

test("joined emoji and a Persian word with U+200C in a user message, an answer and a tool result are drawn unchanged, live and from the history", async (t) => {
  const family = "👨‍👩‍👧‍👦";
  const coder = "👩‍💻";
  const persian = "می\u200cروم";
  const history = [
    user(`hist-u ${family} ${persian}`),
    assistant([{ type: "text", text: `hist-a ${coder} ${persian}` }, { type: "toolCall", id: "t_h1", name: "bash", arguments: { command: `echo ${persian}` } }], "toolUse"),
    result("t_h1", "bash", `hist-r ${family} ${persian}`),
  ];
  const hub = await hubOf(t, { history, open: false });
  const { term } = await tuiOf(t, hub);
  await until(async () => (await term.screen()).includes("hist-r"), "history drawn");
  hub.live(
    { type: "message_end", message: user(`live-u ${family} ${persian}`) },
    { type: "tool_execution_start", toolCallId: "t_l1", toolName: "bash", args: { command: `echo live ${persian}` } },
    { type: "tool_execution_end", toolCallId: "t_l1", toolName: "bash", result: { content: [{ type: "text", text: `live-r ${coder} ${persian}` }] }, isError: false },
    { type: "message_end", message: assistant([{ type: "text", text: `live-a ${family} ${persian}` }]) },
  );
  await until(async () => (await term.screen()).includes("live-a"), "live messages drawn");
  // eslint-disable-next-line no-control-regex
  const drawn = term.raw.replace(/\x1b\[[0-9;]*m|\x1b\]8;;\x07/g, "");
  for (const expected of [
    `hist-u ${family} ${persian}`,
    `hist-a ${coder} ${persian}`,
    `hist-r ${family} ${persian}`,
    `live-u ${family} ${persian}`,
    `live-r ${coder} ${persian}`,
    `live-a ${family} ${persian}`,
  ]) assert.ok(drawn.includes(expected), `missing ${JSON.stringify(expected)}`);
});

test("a line of joined emoji longer than the screen wraps with no line wider than the screen", () => {
  const width = 40;
  const family = "👨‍👩‍👧‍👦";
  const screen = new PiScreen({ terminal: terminal(width, 24), send: async () => ({}), quit: () => undefined, runId: "run-1" });
  screen.frame(inert({ history: [assistant([{ type: "text", text: family.repeat(30) }])], open: false }));
  const lines = screen.ui.render(width);
  for (const line of lines) assert.ok(T.visibleWidth(line) <= width, `line wider than ${width}: ${T.visibleWidth(line)}`);
  const withEmoji = lines.filter((line) => line.includes(family));
  assert.ok(withEmoji.length > 1, `expected joined emoji wrapped across lines, got ${withEmoji.length}`);
});

test("a joiner in a refusal, an agent's name or a waiting tool's name is still cut (including through pi.mjs and run-tui.mjs)", async (t) => {
  const JOINER = /[\u200c\u200d]/;
  // Agent name & refusal helpers in pane.mjs
  assert.equal(panePrintable("my\u200cagent\u200d"), "my agent");
  assert.doesNotMatch(panePrintable("my\u200cagent\u200d"), JOINER);
  assert.equal(spoken("ref\u200cused\u200d!"), "refused!");

  // PiScreen: refusal, link/waiting tool name, run id, model name
  const screen = new PiScreen({ terminal: terminal(), send: async () => ({}), quit: () => undefined, runId: "run-\u200c1\u200d" });
  screen.frame(inert({ history: [], open: false, model: "claude\u200c-5\u200d" }));
  screen.say("ref\u200cused\u200d!", "error");
  screen.setLink("waits for ba\u200csh\u200d");
  const rendered = screen.ui.render(110).join("\n");
  assert.doesNotMatch(rendered, JOINER, rendered);
  assert.ok(rendered.includes("refused!") && rendered.includes("waits for bash"), rendered);

  // Local HTTP/WS server for paneUp + attach in pi.mjs and run-tui.mjs
  const wss = new WebSocketServer({ noServer: true });
  let upgrades = 0;
  const server = createServer((_req, res) => (res.writeHead(404), res.end()));
  server.on("upgrade", (req, socket, head) => {
    upgrades += 1;
    if (upgrades === 2) {
      socket.write("HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\n\r\n");
      return socket.destroy();
    }
    wss.handleUpgrade(req, socket, head, (ws) => ws.close(1000));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => (wss.close(), new Promise((resolve) => server.close(resolve))));
  const { port } = server.address();
  const cli = {
    targetOf: () => ({ base: `http://127.0.0.1:${port}/v2`, token: TOKEN }),
    clientOf: () => ({}),
    fail: (code, message) => Object.assign(new Error(message), { code }),
    request: async () => ({ bytes: Buffer.from(JSON.stringify({ status: "running", pending: { kind: "approval", tool: "ba\u200csh\u200d" } })), late: false }),
  };

  // Through pi.mjs: refusal in close reason and waiting tool name in link
  let piErr = "";
  let piLink = "";
  const piTuiMod = await import("../lib/pi-tui.mjs");
  const piCommand = {
    ...PI,
    loadTui: async () => ({
      ...piTuiMod,
      runPiTui: async ({ attach }) => {
        const stop = new AbortController();
        await attach({ signal: stop.signal, say: (words) => { piLink = words; stop.abort(); } }).catch(() => {});
        return { closed: { code: 4403, reason: "ref\u200cused\u200d!" } };
      },
    }),
  };
  const code = await piCommand.run({
    values: { run: "run-1" },
    env: {},
    io: { stdin: { isTTY: true }, stdout: { isTTY: true, write: () => {} }, stderr: { write: (chunk) => { piErr += chunk; } } },
    cli,
  });
  assert.equal(code, 1);
  assert.ok(piLink.includes("bash"), piLink);
  assert.doesNotMatch(piLink, JOINER, piLink);
  assert.ok(piErr.includes("agentrun pi: refused!\n"), piErr);
  assert.doesNotMatch(piErr, JOINER, piErr);

  // Through run-tui.mjs: waiting tool name in state()
  let runTuiState;
  const cacheDir = mkdtempSync(join(tmpdir(), "run-tui-cache-"));
  t.after(() => rmSync(cacheDir, { recursive: true, force: true }));
  await assert.rejects(
    () => runTui(
      {
        name: "grok",
        label: "Grok",
        harness: "grok",
        variable: "AGENTRUN_GROK_AGENT",
        program: async () => "/bin/true",
        helper: async ({ state }) => {
          runTuiState = await state();
          throw new Error("stop-after-state");
        },
        launch: () => { throw new Error("unreachable"); },
      },
      { values: { run: "run-1" }, env: { XDG_CACHE_HOME: cacheDir }, io: { stderr: { write: () => {} }, stdout: { write: () => {} } }, cli },
    ),
    /stop-after-state/,
  );
  assert.ok(runTuiState?.waits?.includes("bash"), JSON.stringify(runTuiState));
  assert.doesNotMatch(runTuiState.waits, JOINER, JSON.stringify(runTuiState));
});

const askCall = (args, id = "ask") => ({ type: "toolCall", name: "ask_person", id, arguments: args });
const askedResult = (question, id = "ask") => result(id, "ask_person", `Asked the person: ${question} Waiting for their answer.`);
const color = { question: "Which color?" };
const choices = {
  ...color, multiSelect: true,
  options: [{ label: "Green", description: "Like moss", preview: "not shown" }, { label: "Blue" }],
};

function questionScreen(history = []) {
  const screen = new PiScreen({ terminal: terminal(), runId: "run-1" });
  screen.frame(inert({ history }));
  return screen;
}

const chatText = (screen, width = 110) => screen.chat.render(width).map((line) => stripVTControlCharacters(line).trim()).filter(Boolean).join("\n");
const showQuestion = (screen, pending) => screen.pause("question", parkOf({ pending: { kind: "question", asked_at: "now", ...pending } }));

test("trigger and server inputs are dim notices, and only the person's own echo clears a lost draft", () => {
  const words = "look again";
  const screen = questionScreen([user("first message"), { ...user(words), origin: "trigger" }]);
  const boxes = () => screen.chat.children.filter((child) => child instanceof UserMessageComponent);
  assert.equal(boxes().length, 1);
  assert.equal(screen.mine.has(words), false);
  assert.equal(screen.mine.has(`agentrun: this came in through a trigger:\n${words}`), false, "nor for a person's draft that repeats the notice");
  screen.editor.setText(words);
  screen.lost = { text: words, had: 0 };
  const echo = (message) => screen.frame(inert({ message: { type: "message_end", message } }));
  echo({ ...user([{ type: "text", text: words }]), origin: "server" });
  assert.equal(screen.editor.getText(), words);
  assert.equal(boxes().length, 1);
  echo({ ...user("one\x1b[2J\ntwo\u200dthree"), origin: "trigger" });
  const trigger = "agentrun: this came in through a trigger:";
  const server = "agentrun: the server wrote this:";
  assert.equal(chatText(screen), ["first message", trigger, words, server, words, trigger, "one[2J", "two\u200dthree"].join("\n"));
  const lines = screen.chat.render(110);
  for (const line of lines.filter((line) => /agentrun:|look again|one\[2J|three/.test(line))) assert.ok(line.includes("\x1b[2m"), JSON.stringify(line));
  echo(user(words));
  assert.equal(screen.editor.getText(), "");
  assert.equal(screen.mine.get(words), 1);
  assert.equal(boxes().length, 2);
  assert.equal(count(chatText(screen), words), 3);
});

test("a live question replaces the call and result once, below the streamed words, then shrinks above the accepted answer", () => {
  const screen = questionScreen();
  const text = "One last detail.";
  screen.frame({ live: { id: "a", at: 0, text } });
  assert.match(chatText(screen), /One last detail/);
  screen.event({ type: "message_end", message: assistant([{ type: "text", text }, askCall(color)], "toolUse") });
  screen.event({ type: "tool_execution_start", toolCallId: "ask", toolName: "ask_person", args: color });
  screen.event({ type: "tool_execution_end", toolCallId: "ask", toolName: "ask_person", result: askedResult(color.question), isError: false });
  screen.event({ type: "agent_settled" });
  showQuestion(screen, color);
  showQuestion(screen, color);
  assert.equal(chatText(screen), "One last detail.\nagentrun: the run asks you: Which color? Your next message here is the answer.");
  screen.outgoing("Ochre", screen.park);
  screen.setLink("sending", { sent: true });
  assert.equal(chatText(screen), "One last detail.\nWhich color?\nOchre");
});

test("a cut and a fresh history leave just the waiting notice for the call", async (t) => {
  let controls;
  const hub = await hubOf(t, { history: [user("Pick a paint.")] });
  const { term } = await tuiOf(t, hub, { pausing: (value) => (controls = value) });
  await until(async () => (await term.screen()).includes("Pick a paint."), "initial history");
  hub.history = { history: [assistant([{ type: "text", text: "Checking again." }, askCall(color)], "toolUse"), askedResult(color.question)] };
  hub.drop(1006);
  await until(async () => (await term.screen()).includes("Checking again."), "new history");
  controls.looking()({ pending: { kind: "question", ...color } });
  await until(async () => (await term.screen()).includes("waiting for your answer"), "waiting notice");
  const drawn = await term.screen();
  assert.equal(count(drawn, color.question), 1);
  assert.match(drawn, /the run asks you: Which color\?/);
  assert.doesNotMatch(drawn, /ask_person|Asked the person/);
});

test("history keeps a past question and its labels above the answer even when the same question waits again", () => {
  const args = { questions: [choices] };
  const screen = questionScreen([
    assistant([askCall(args)], "toolUse"), askedResult(color.question), user("Both"),
    assistant([askCall(color, "again")], "toolUse"), askedResult(color.question, "again"),
  ]);
  showQuestion(screen, color);
  assert.equal(chatText(screen), "Which color? [Green, Blue]\nBoth\nagentrun: the run asks you: Which color? Your next message here is the answer.");
});

test("several questions in a call stay readable without a notice or result, one line each", () => {
  const args = { question: "How many?", questions: [choices, { question: "What size?" }] };
  const screen = questionScreen([assistant([askCall(args)], "toolUse")]);
  assert.equal(chatText(screen), "How many?\nWhich color? [Green, Blue]\nWhat size?");
  showQuestion(screen, { question: "Which room?" });
  assert.match(chatText(screen), /How many\?\nWhich color\? \[Green, Blue\]\nWhat size\?\n.*Which room\?/);
});

test("a plain notice can already include labels, and covers only the questions it names", () => {
  const screen = questionScreen([assistant([askCall({ questions: [choices, { question: "Which room?" }] })], "toolUse")]);
  showQuestion(screen, { question: "Which color? [Green, Blue]" });
  assert.equal(chatText(screen), "Which room?\nagentrun: the run asks you: Which color? [Green, Blue] Your next message here is the answer.");
});

for (const [name, end] of [["dots", "..."], ["an ellipsis", "…"]]) {
  test(`a long question the run read cut with ${name} stands once, whole, and stays whole above the answer`, () => {
    const question = `Which color for ${"the long wall and ".repeat(40)}the door?`;
    const screen = questionScreen([assistant([askCall({ question })], "toolUse")]);
    showQuestion(screen, { question: question.slice(0, 486) + end });
    const drawn = chatText(screen).replace(/\s+/g, " ");
    assert.equal(drawn, `agentrun: the run asks you: ${question} Your next message here is the answer.`);
    screen.addMessage(user("Green"));
    assert.equal(chatText(screen).replace(/\s+/g, " "), `${question} Green`);
  });
}

test("two long questions of one round stand once each, and one the notice does not name stays", () => {
  const long = (what) => `${what} ${"and what goes with it ".repeat(30)}?`;
  const [wall, door] = [long("Which wall"), long("Which door")];
  const screen = questionScreen([assistant([askCall({ question: wall }, "a"), askCall({ question: door }, "b"), askCall({ question: "Which room?" }, "c")], "toolUse")]);
  showQuestion(screen, { question: [wall, door].map((q) => `${q.slice(0, 486)}...`).join("\n\n") });
  const drawn = chatText(screen).replace(/\s+/g, " ");
  assert.equal(drawn, `Which room? agentrun: the run asks you: ${wall} ${door} Your next message here is the answer.`);
});

test("a question over several lines stands once, also where the run read has it on one line", () => {
  const question = "Which color?\n- for the door\n- for the wall";
  for (const said of [question, question.replaceAll("\n", " ")]) {
    const screen = questionScreen([assistant([askCall({ question })], "toolUse")]);
    showQuestion(screen, { question: said });
    assert.equal(count(chatText(screen), "for the wall"), 1);
  }
});

test("a short question that ends in dots is no cut one: another that begins like it stays", () => {
  const screen = questionScreen([assistant([askCall({ question: "Which color do you want?" })], "toolUse")]);
  showQuestion(screen, { question: "Which color..." });
  assert.match(chatText(screen), /^Which color do you want\?\nagentrun: the run asks you: Which color\.\.\. /);
});

test("a failed or stopped question keeps its error alongside a successful ask", () => {
  const screen = questionScreen([
    assistant([askCall({ question: "Try again?" }, "bad")], "toolUse"),
    result("bad", "ask_person", "Question refused", true),
    assistant([askCall({ question: "Continue?" }, "stop")], "aborted"),
  ]);
  screen.event({ type: "tool_execution_start", toolCallId: "live", toolName: "ask_person", args: { question: "Ready?" } });
  screen.event({ type: "agent_settled", aborted: true });
  screen.event({ type: "tool_execution_start", toolCallId: "ask", toolName: "ask_person", args: color });
  screen.event({ type: "tool_execution_end", toolCallId: "ask", toolName: "ask_person", result: askedResult(color.question), isError: false });
  showQuestion(screen, color);
  const drawn = chatText(screen);
  assert.match(drawn, /Try again\?[\s\S]*Question refused/);
  assert.equal(count(drawn, "Operation aborted"), 2);
  assert.equal(count(drawn, color.question), 1);
});

test("a tool end on its own keeps the question until the notice arrives and still reports a live error", () => {
  const screen = questionScreen();
  screen.event({ type: "tool_execution_end", toolCallId: "bad", toolName: "ask_person", result: result("bad", "ask_person", "Bad options"), isError: true });
  screen.event({ type: "tool_execution_end", toolCallId: "ask", toolName: "ask_person", result: askedResult(color.question), isError: false });
  assert.match(chatText(screen), /Bad options[\s\S]*\nWhich color\?$/);
  showQuestion(screen, color);
  assert.equal(count(chatText(screen), color.question), 1);
  assert.doesNotMatch(chatText(screen), /Asked the person/);
});

test("choices show labels and optional descriptions once, with controls removed and no previews", () => {
  const screen = questionScreen();
  const questions = [{ question: "Which\x07 color?", options: [
    { label: "Gr\u200been", description: "Like\x1b moss 👩\u200d💻", preview: "not shown" }, { label: "Blue" },
  ] }];
  showQuestion(screen, { question: "Which color? [Green, Blue]", questions });
  assert.equal(chatText(screen), "agentrun: the run asks you: Which color?\nGreen — Like moss 👩\u200d💻\nBlue\nYour next message here is the answer.");
});

test("a mixed list gives the multi-select hint only to the question with choices and collapses after the answer", () => {
  const questions = [choices, { question: "What size?" }];
  const screen = questionScreen([assistant([askCall({ questions })], "toolUse"), askedResult("Which color? What size?")]);
  showQuestion(screen, { question: "1. Which color? [Green, Blue]\n\n2. What size?", questions });
  assert.equal(chatText(screen), "agentrun: the run asks you: 1. Which color? (choose one or more)\nGreen — Like moss\nBlue\n2. What size?\nYour next message here is the answer.");
  screen.addMessage(user("Both, large"));
  assert.equal(chatText(screen), "Which color? [Green, Blue]\nWhat size?\nBoth, large");
});

test("a narrow terminal wraps the entire choice description", () => {
  const screen = questionScreen();
  const description = "compare every shade ".repeat(12) + "through the last sample";
  showQuestion(screen, { question: "Which color? [Green, Blue]", questions: [{ ...color, options: [{ label: "Green", description }, { label: "Blue" }] }] });
  assert.ok(chatText(screen, 24).replace(/\s+/g, " ").includes(description));
});

test("the timeline of a run without a session shows an earlier question and folds the current one", () => {
  const screen = questionScreen();
  screen.drawTalk({ rows: [
    { kind: "tool_use", tool_name: "ask_person", summary: "Asked you: Which color?", questions: [choices] },
    { kind: "user_message", text: "Both" },
    { kind: "tool_use", tool_name: "ask_person", summary: "Asked you: Which room?" },
  ] });
  showQuestion(screen, { question: "Which room?" });
  assert.equal(chatText(screen), "Which color? [Green, Blue]\nBoth\nagentrun: the run asks you: Which room? Your next message here is the answer.");
});

test("a question the run waits on keeps U+200C and U+200D, as a message does, and is still cut of its controls", () => {
  const question = "می\u200cروم 👩\u200d💻?";
  const screen = new PiScreen({ terminal: terminal(), send: async () => ({}), quit: () => undefined, runId: "run-1" });
  screen.frame({ history: [], open: false });
  const parked = parkOf({ status: "awaiting_input", pending: { kind: "question", question: `${question}\u200b\x07`, asked_at: "t" } });
  screen.pause(parked.park, parked);
  const line = screen.ui.render(110).find((drawn) => drawn.includes("the run asks you:"));
  assert.ok(line?.includes(`the run asks you: ${question} Your next`), JSON.stringify(line));
});

test("live pieces render in place with AssistantMessageComponent before message_end and each line appears once after message_end, including around tool calls", async (t) => {
  const hub = await hubOf(t, { history: [], open: true, model: "claude-sonnet-5-5" });
  const { term } = await tuiOf(t, hub);

  hub.live({ type: "agent_start" }, { type: "message_end", message: user("Explain it.") });
  hub.send({ live: { id: "ans-1", at: 0, text: "Line one of the answer.\n" } });
  await until(async () => (await term.screen()).includes("Line one of the answer."), "first live piece shown", 2_000);
  hub.send({ live: { id: "ans-1", at: 0, text: "Line two still streaming." } });
  await until(async () => (await term.screen()).includes("Line two still streaming."), "second live piece shown", 2_000);

  // Final message_end replaces the streamed component in place and adds a tool call.
  hub.live(
    { type: "message_end", message: assistant([{ type: "text", text: "Line one of the answer.\nLine two still streaming. Finished." }, { type: "toolCall", id: "tc1", name: "bash", arguments: { command: "echo hi" } }], "toolUse") },
    { type: "tool_execution_start", toolCallId: "tc1", toolName: "bash", args: { command: "echo hi" } },
    { type: "tool_execution_end", toolCallId: "tc1", toolName: "bash", result: { content: [{ type: "text", text: "hi" }] }, isError: false },
  );
  await until(async () => (await term.screen()).includes("Finished."), "final answer rendered", 2_000);

  const afterFirst = await term.screen();
  assert.equal(count(afterFirst, "Line one of the answer."), 1, "line one shown exactly once");
  assert.equal(count(afterFirst, "Line two still streaming."), 1, "line two shown exactly once");

  // Second streamed answer after the tool call renders cleanly too.
  hub.send({ live: { id: "ans-2", at: 0, text: "After tool: all good." } });
  await until(async () => (await term.screen()).includes("After tool: all good."), "second streamed answer shown", 2_000);
  hub.live(
    { type: "message_end", message: assistant([{ type: "text", text: "After tool: all good. Done." }]) },
    { type: "agent_settled" },
  );
  await until(async () => (await term.screen()).includes("After tool: all good. Done."), "second final answer rendered", 2_000);
  const afterSecond = await term.screen();
  assert.equal(count(afterSecond, "After tool: all good."), 1, "second answer shown once");
});

test("live pieces clear on retry/clear frame, on agent_settled without message_end, and on reconnect with fresh history; control sequences in live text stay inert", async (t) => {
  const history = { history: [], open: true, model: "claude-sonnet-5-5" };
  const hub = await hubOf(t, () => history);
  const { term } = await tuiOf(t, hub);

  // Attempt 1 with an OSC title escape sequence inside live text: must stay inert.
  hub.send({ live: { id: "try-1", at: 0, text: "First attempt\x1b]0;pwned\x07 draft" } });
  await until(async () => (await term.screen()).includes("First attempt"), "attempt 1 shown", 2_000);
  assert.deepEqual(term.titles, [], "OSC title inside live text never executes");

  // Explicit clear removes attempt 1 from screen.
  hub.send({ live: { id: "try-1", clear: true } });
  await until(async () => !(await term.screen()).includes("First attempt"), "attempt 1 cleared", 2_000);

  // Attempt 2 replaced directly by attempt 3 (new id without explicit clear).
  hub.send({ live: { id: "try-2", at: 0, text: "Second attempt text" } });
  await until(async () => (await term.screen()).includes("Second attempt text"), "attempt 2 shown", 2_000);
  hub.send({ live: { id: "try-3", at: 0, text: "Third attempt text" } });
  await until(async () => {
    const shown = await term.screen();
    return shown.includes("Third attempt text") && !shown.includes("Second attempt text");
  }, "attempt 3 replaces attempt 2", 2_000);

  // agent_settled without message_end (e.g. abort/refusal) clears streamed text.
  hub.live({ type: "agent_settled", aborted: true });
  await until(async () => !(await term.screen()).includes("Third attempt text"), "settled without message_end clears live text", 2_000);

  // Connection cut mid-stream and reconnect with fresh history clears stale live text without duplicating it.
  hub.send({ live: { id: "cut-1", at: 0, text: "Partial before cut" } });
  await until(async () => (await term.screen()).includes("Partial before cut"), "partial before cut shown", 2_000);
  history.history = [assistant([{ type: "text", text: "Committed after reconnect." }])];
  history.open = false;
  hub.drop(1006);
  await until(() => hub.sockets.length === 2, "reconnected", 2_000);
  await until(async () => {
    const shown = await term.screen();
    return shown.includes("Committed after reconnect.") && !shown.includes("Partial before cut");
  }, "fresh history clears stale partial", 2_000);

  // Malformed live frames are ignored safely.
  hub.send({ live: { id: 123, at: 0, text: "bad" } });
  hub.send({ live: { id: "ok", at: "0", text: "bad" } });
  hub.send({ live: null });
  await settle(80);
  assert.equal((await term.screen()).includes("bad"), false);
});

const keptStop = "The stop is sent once the run is back.";
const endedTurn = "The turn had already ended.";
const uncertainTurn = "The run may have gone on to another turn. Press Esc again to stop it.";

async function cutBeforeHistory(hub) {
  hub.history = {};
  hub.drop(1006);
  await until(() => hub.sockets.length === 2, "reconnected without history");
}

/** A kept stop is decided: `notice` stands on the screen, or `sent` commands reached the run and its own line is gone. */
const decided = (term, hub, notice, sent) => until(async () => {
  const screen = await term.screen();
  return notice ? screen.includes(notice) : hub.got.length === sent && !screen.includes(keptStop);
}, "the kept stop decided");

for (const [name, history, open, notice] of [
  ["still working", ["first"], true],
  ["settled", ["first"], false, endedTurn],
  ["a wake started another turn", ["first", "wake"], true, uncertainTurn],
  ["missing from truncated history", ["later"], true, uncertainTurn],
  ["the same words twice", ["first", "first"], true, uncertainTurn],
]) test(`Esc during reconnect waits for history: ${name}`, async (t) => {
  const hub = await hubOf(t, { history: [user("first")], open: true });
  const { term } = await tuiOf(t, hub);
  await until(async () => (await term.screen()).includes("Working."), "working");
  await cutBeforeHistory(hub);
  for (let i = 0; i < 3; i++) await term.type("\x1b");
  const waiting = await term.screen();
  assert.deepEqual(hub.got, []);
  hub.send({ history: history.map(user), open, truncated: name.startsWith("missing") });
  await decided(term, hub, notice, 1);
  await settle();
  assert.deepEqual(hub.got.map(({ event }) => event), notice ? [] : [{ type: "abort" }]);
  const screen = await term.screen();
  if (notice) assert.ok(screen.includes(notice), screen);
  assert.equal(count(waiting, keptStop), 1);
  assert.ok(!screen.includes(keptStop));
  assert.doesNotMatch(screen, /not connected to the run/);
});

test("Esc in a trigger's turn during a reconnect is kept and sent once that turn is seen again", async (t) => {
  const woken = { ...user("look again"), origin: "trigger" };
  const hub = await hubOf(t, { history: [user("first"), woken], open: true });
  const { term } = await tuiOf(t, hub);
  await until(async () => (await term.screen()).includes("Working."), "working");
  await cutBeforeHistory(hub);
  await term.type("\x1b");
  await settle();
  hub.send({ history: [user("first"), woken], open: true });
  await decided(term, hub, undefined, 1);
  assert.deepEqual(hub.got.map(({ event }) => event), [{ type: "abort" }]);
});

test("a stop for a just-sent message precedes a line typed during the cut", async (t) => {
  const hub = await hubOf(t, { history: [user("earlier")] });
  const { term } = await tuiOf(t, hub);
  await until(async () => (await term.screen()).includes("earlier"), "attached");
  await term.type("new task");
  await term.type("\r");
  await until(() => hub.got.length === 1, "prompt");
  await cutBeforeHistory(hub);
  await term.type("\x1b");
  await term.type("next task");
  await term.type("\r");
  assert.equal(hub.got.length, 1, "no stop before history");
  hub.send({ history: [user("earlier"), user("new task")], open: true });
  await until(() => hub.got.length >= 2, "replay");
  await settle();
  assert.deepEqual(hub.got.slice(1).map(({ event }) => event), [{ type: "abort" }, { type: "steer", message: "next task" }]);
});

for (const newer of [false, true]) test(`a stop whose ack was lost checks history (newer message: ${newer})`, async (t) => {
  const hub = await hubOf(t, { history: [user("first")], open: true });
  hub.acks = false;
  const { term } = await tuiOf(t, hub);
  await until(async () => (await term.screen()).includes("Working."), "working");
  await term.type("\x1b");
  await until(() => hub.got.length === 1, "stop");
  await cutBeforeHistory(hub);
  hub.send({ history: newer ? [user("first"), user("second")] : [user("first")], open: true });
  await decided(term, hub, newer ? uncertainTurn : undefined, 2);
  await settle();
  assert.deepEqual(hub.got.map(({ event }) => event.type), newer ? ["abort"] : ["abort", "abort"]);
  assert.doesNotMatch(await term.screen(), /may still have taken this message/);
});

for (const outcome of ["echo", "refusal", "cut", "queued", "history"]) test(`Sending preview clears on ${outcome}`, async (t) => {
  const hub = await hubOf(t);
  hub.acks = false;
  const { term } = await tuiOf(t, hub);
  await until(async () => (await term.screen()).includes("Fixed add"), "attached");
  await term.type("small task");
  await term.type("\r");
  await until(() => hub.got.length === 1, "sent");
  assert.match(await term.screen(), /Sending: small task/);
  if (outcome === "echo") hub.live({ type: "message_end", message: user("small task") });
  else if (outcome === "cut") await cutBeforeHistory(hub);
  else if (outcome === "queued") hub.live({ type: "queue_update", steering: ["small task"] });
  else if (outcome === "history") hub.send({ history: HISTORY });
  else hub.send({ ack: hub.got[0].ack, error: { message: "Try tomorrow" } });
  await settle();
  const screen = await term.screen();
  assert.doesNotMatch(screen, /Sending:/);
  assert.equal(count(screen, "small task"), ["echo", "queued", "refusal"].includes(outcome) ? 1 : 0);
  if (outcome === "refusal") assert.match(screen, /Try tomorrow/);
});

test("Sending survives an unrelated queue update while the streaming answer finishes in place", async (t) => {
  const hub = await hubOf(t, { history: [user("first")], open: true });
  hub.acks = false;
  const { term } = await tuiOf(t, hub);
  hub.send({ live: { id: "a", at: 0, text: "Blue sky" } });
  await until(async () => (await term.screen()).includes("Blue sky"), "partial answer");
  await term.type("another task");
  await term.type("\r");
  hub.live({ type: "queue_update", steering: ["other"] });
  hub.send({ live: { id: "a", at: 0, text: " today" } });
  await until(async () => (await term.screen()).includes("Blue sky today"), "continued answer");
  hub.live({ type: "message_end", message: assistant([{ type: "text", text: "Blue sky today." }]) });
  await until(async () => (await term.screen()).includes("Blue sky today."), "finished answer");
  const screen = await term.screen();
  assert.equal(count(screen, "Blue sky"), 1);
  assert.match(screen, /Sending: another task/);
});

test("Esc with no socket keeps one stop and sends it only after the next history", async (t) => {
  const hub = await hubOf(t, { history: [user("first")], open: true });
  let resume;
  const attach = async () => {
    if (hub.sockets.length) await new Promise((resolve) => (resume = resolve));
    return hub.attach();
  };
  const { term } = await tuiOf(t, hub, { attach });
  await until(async () => (await term.screen()).includes("Working."), "working");
  hub.drop(1006);
  await until(() => resume, "no socket");
  await term.type("\x1b");
  await term.type("\x1b");
  const waiting = await term.screen();
  resume();
  await decided(term, hub, undefined, 1);
  await settle();
  assert.deepEqual(hub.got.map(({ event }) => event), [{ type: "abort" }]);
  assert.equal(count(waiting, keptStop), 1);
  assert.doesNotMatch(await term.screen(), /not connected to the run/);
});

for (const acks of [true, false]) test(`a second Esc while the stopped turn winds down stops the message that waits, once${acks ? "" : ", also before the first is answered"}`, async (t) => {
  const hub = await hubOf(t, { history: [user("first")], open: true });
  const { term } = await tuiOf(t, hub);
  await until(async () => (await term.screen()).includes("Working."), "working");
  const types = () => hub.got.map(({ event }) => event.type);
  await term.type("second");
  await term.type("\r");
  await until(() => hub.got.length === 1, "the message");
  hub.acks = acks;
  await term.type("\x1b");
  await until(() => hub.got.length === 2, "the turn's stop");
  await settle();
  await term.type("\x1b");
  await until(() => hub.got.length === 3, "the message's stop, the turn not yet over");
  await term.type("\x1b");
  await settle();
  assert.deepEqual(types(), ["steer", "abort", "abort"], "nothing is left to stop");
  hub.live({ type: "agent_settled", aborted: true });
  hub.live({ type: "message_end", message: user("second") });
  hub.live({ type: "agent_start" });
  await until(async () => (await term.screen()).includes("Working."), "its turn seen to begin");
  await term.type("\x1b");
  await settle();
  assert.equal(hub.got.length, 3, "it was stopped already");
});

test("a refused stop of the message that waits leaves the turn stopped: the next Esc is the message's again", async (t) => {
  const hub = await hubOf(t, { history: [user("first")], open: true });
  const { term } = await tuiOf(t, hub);
  await until(async () => (await term.screen()).includes("Working."), "working");
  await term.type("second");
  await term.type("\r");
  await until(() => hub.got.length === 1, "the message");
  await term.type("\x1b");
  await until(() => hub.got.length === 2, "the turn's stop");
  await settle();
  hub.acks = false;
  await term.type("\x1b");
  await until(() => hub.got.length === 3, "the message's stop");
  hub.send({ ack: hub.got.at(-1).ack, error: { message: "agentrun: not now" } });
  await until(async () => (await term.screen()).includes("agentrun: not now"), "the refusal");
  hub.acks = true;
  await term.type("\x1b");
  await until(() => hub.got.length === 4, "the message's stop once more");
  await settle();
  await term.type("\x1b");
  await settle();
  assert.equal(hub.got.length, 4, "the turn was stopped already, and now the message is");
});

test("a second Esc while the stopped turn winds down sends nothing with no message waiting, or one the turn has read", async (t) => {
  const hub = await hubOf(t, { history: [user("first")], open: true });
  const { term } = await tuiOf(t, hub);
  await until(async () => (await term.screen()).includes("Working."), "working");
  await term.type("\x1b");
  await until(() => hub.got.length === 1, "the turn's stop");
  await term.type("\x1b");
  await settle();
  assert.equal(hub.got.length, 1, "nothing waits");
  hub.live({ type: "agent_settled", aborted: true });
  hub.live({ type: "agent_start" });
  await until(async () => (await term.screen()).includes("Working."), "another turn");
  await term.type("read in it");
  await term.type("\r");
  await until(() => hub.got.length === 2, "the message");
  hub.live({ type: "message_end", message: user("read in it") });
  await settle();
  await term.type("\x1b");
  await until(() => hub.got.length === 3, "that turn's stop");
  await term.type("\x1b");
  await settle();
  assert.equal(hub.got.length, 3, "the message went with its turn");
});

test("Esc for a just-sent message stays one stop when its turn starts before settling", async (t) => {
  const hub = await hubOf(t);
  const { term } = await tuiOf(t, hub);
  await until(async () => (await term.screen()).includes("Fixed add"), "history");
  await term.type("short task");
  await term.type("\r");
  await term.type("\x1b");
  await until(() => hub.got.length === 2, "first stop");
  hub.live({ type: "agent_start" }, { type: "message_end", message: user("short task") });
  await until(async () => (await term.screen()).includes("Working."), "turn started");
  await term.type("\x1b");
  assert.deepEqual(hub.got.map(({ event }) => event.type), ["prompt", "abort"]);
});

test("a shorter history cannot disambiguate a stop for repeated words", async (t) => {
  const hub = await hubOf(t, { history: [user("again"), user("again")], open: true });
  const { term } = await tuiOf(t, hub);
  await until(async () => (await term.screen()).includes("Working."), "working");
  await cutBeforeHistory(hub);
  await term.type("\x1b");
  hub.send({ history: [user("again")], open: true, truncated: true });
  await until(async () => (await term.screen()).includes(uncertainTurn), "ambiguous stop");
  assert.deepEqual(hub.got, []);
  await term.type("\x1b");
  await until(() => hub.got.length === 1, "explicit stop");
  assert.deepEqual(hub.got[0].event, { type: "abort" });
});

test("a steer last in open history leaves the kept stop uncertain", async (t) => {
  const hub = await hubOf(t, { history: [user("first")], open: true });
  const { term } = await tuiOf(t, hub);
  await until(async () => (await term.screen()).includes("Working."), "working");
  await term.type("also the docs");
  await term.type("\r");
  await until(() => hub.got.length === 1, "steer");
  await cutBeforeHistory(hub);
  await term.type("\x1b");
  hub.send({ history: [user("first"), user("also the docs")], open: true });
  await decided(term, hub, uncertainTurn);
  await settle();
  assert.deepEqual(hub.got.map(({ event }) => event.type), ["steer"]);
  assert.ok((await term.screen()).includes(uncertainTurn));
});

for (const [name, previous, finished] of [
  ["absent", false, false],
  ["only the earlier copy answered", true, false],
  ["both copies answered", true, true],
]) test(`a stop for a just-sent message returns to idle history: ${name}`, async (t) => {
  const pair = [user("again"), assistant([{ type: "text", text: "Done." }])];
  const history = previous ? pair : [user("earlier")];
  const hub = await hubOf(t, { history, open: false });
  const { term } = await tuiOf(t, hub);
  await until(async () => (await term.screen()).includes(previous ? "Done." : "earlier"), "history");
  await term.type("again");
  await term.type("\r");
  await until(() => hub.got.length === 1, "prompt");
  await cutBeforeHistory(hub);
  await term.type("\x1b");
  hub.send({ history: finished ? [...history, ...pair] : history, open: false });
  await decided(term, hub, finished ? endedTurn : "The stop was not sent. If your message starts, press Esc again.");
  await settle();
  assert.deepEqual(hub.got.map(({ event }) => event.type), ["prompt"]);
  if (!finished) {
    hub.live({ type: "message_end", message: user("again") }, { type: "agent_start" });
    await until(async () => (await term.screen()).includes("Working."), "turn started");
    await term.type("\x1b");
    await until(() => hub.got.length === 2, "the stop");
    assert.deepEqual(hub.got.map(({ event }) => event.type), ["prompt", "abort"]);
  }
});

test("a question while a stop waits explains why the stop did not go", async (t) => {
  const hub = await hubOf(t, { history: [user("first")], open: true });
  let controls;
  const { term } = await tuiOf(t, hub, { pausing: (handle) => (controls = handle) });
  await until(async () => (await term.screen()).includes("Working."), "working");
  await cutBeforeHistory(hub);
  await term.type("\x1b");
  controls.looking()({ pending: { kind: "question", question: "Which file?" } });
  await until(async () => (await term.screen()).includes("Which file?"), "question");
  const screen = await term.screen();
  assert.match(screen, /The stop was not sent: the run waits for your answer\./);
  assert.ok(!screen.includes(keptStop) && !screen.includes(endedTurn));
  assert.deepEqual(hub.got, []);
});

test("a new user message allows Esc again without an intervening agent_settled", async (t) => {
  const hub = await hubOf(t, { history: [user("first")], open: true });
  const { term } = await tuiOf(t, hub);
  await until(async () => (await term.screen()).includes("Working."), "working");
  await term.type("\x1b");
  await until(() => hub.got.length === 1, "first stop");
  hub.live({ type: "message_end", message: user("second") });
  await until(async () => (await term.screen()).includes("second"), "new user message");
  await term.type("\x1b");
  assert.deepEqual(hub.got.map(({ event }) => event.type), ["abort", "abort"]);
});

for (const [name, hidden] of [["a zero-width space", "fix\u200b the readme"], ["a left-to-right mark at the end", "fix the readme\u200e"]]) test(`the Sending preview of a pasted message with ${name} goes once the run sends it back`, async (t) => {
  const hub = await hubOf(t);
  const { term } = await tuiOf(t, hub);
  await until(async () => (await term.screen()).includes("Fixed add"), "attached");
  await term.type(`\x1b[200~${hidden}\x1b[201~`);
  await term.type("\r");
  await until(() => hub.got.length === 1, "sent");
  hub.live({ type: "message_end", message: user(hub.got[0].event.message) });
  await settle();
  const screen = await term.screen();
  assert.doesNotMatch(screen, /Sending:/);
  assert.equal(count(screen, "fix the readme"), 1);
});

// The run sends what it kept while it read the history right behind it, in one go.
const begins = (text) => [{ type: "message_end", message: user(text) }, { type: "agent_start" }];
for (const [name, behind, notice] of [
  ["the turn's end, then another message and its turn", [{ type: "agent_settled" }, ...begins("wake")], uncertainTurn],
  ["the turn's end, then a turn with no message shown", [{ type: "agent_settled" }, { type: "agent_start" }], uncertainTurn],
  ["the turn's end alone", [{ type: "agent_settled" }], endedTurn],
  ["nothing", [], undefined],
]) test(`a kept stop is decided on the history and what comes right behind it: ${name}`, async (t) => {
  const hub = await hubOf(t, { history: [user("first")], open: true });
  const { term } = await tuiOf(t, hub);
  await until(async () => (await term.screen()).includes("Working."), "working");
  await cutBeforeHistory(hub);
  await term.type("\x1b");
  await term.type("next task");
  await term.type("\r");
  hub.send({ history: [user("first")], open: true });
  hub.live(...behind);
  await until(() => hub.got.some(({ event }) => event.message === "next task"), "the waiting message");
  await decided(term, hub, notice, 2);
  await settle();
  const types = hub.got.map(({ event }) => event.type);
  assert.deepEqual(types, notice === undefined ? ["abort", "steer"] : [notice === endedTurn ? "prompt" : "steer"]);
  const screen = await term.screen();
  if (notice) assert.ok(screen.includes(notice), screen);
  assert.ok(!screen.includes(keptStop) && !screen.includes(NOT_OFFERED), screen);
  assert.equal(hub.asked.length, 1);
});

test("a kept stop for a just-sent message goes out when its turn begins right behind the history", async (t) => {
  const hub = await hubOf(t, { history: [user("earlier")], open: false });
  const { term } = await tuiOf(t, hub);
  await until(async () => (await term.screen()).includes("earlier"), "attached");
  await term.type("new task");
  await term.type("\r");
  await until(() => hub.got.length === 1, "prompt");
  await cutBeforeHistory(hub);
  await term.type("\x1b");
  hub.send({ history: [user("earlier")], open: false });
  hub.live(...begins("new task"));
  await until(() => hub.got.length === 2, "the stop");
  assert.deepEqual(hub.got.map(({ event }) => event.type), ["prompt", "abort"]);
});

test("until the run has answered, a kept stop and all typed wait; a connection lost meanwhile asks anew", async (t) => {
  const hub = await hubOf(t, { history: [user("first")], open: true });
  hub.tells = false;
  const { term } = await tuiOf(t, hub);
  await until(async () => (await term.screen()).includes("Working."), "working");
  await cutBeforeHistory(hub);
  await term.type("\x1b");
  hub.send({ history: [user("first")], open: true });
  await until(() => hub.asked.length === 1, "asked");
  await term.type("\x1b");
  await term.type("typed meanwhile");
  await term.type("\r");
  await settle();
  assert.deepEqual(hub.got, [], "nothing before the answer");
  assert.ok((await term.screen()).includes(keptStop));
  hub.drop(1006);
  await until(() => hub.sockets.length === 3, "the redial");
  assert.deepEqual(hub.got, []);
  hub.send({ history: [user("first")], open: true });
  await until(() => hub.asked.length === 2, "asked anew");
  hub.tell();
  await until(() => hub.got.length === 2, "the stop, then the message");
  assert.deepEqual(hub.got.map(({ event }) => event), [{ type: "abort" }, { type: "steer", message: "typed meanwhile" }]);
});

test("a second history on the same connection before a kept stop is decided still sends one stop and one message", async (t) => {
  const hub = await hubOf(t, { history: [user("first")], open: true });
  hub.tells = false;
  hub.acks = false;
  const { term } = await tuiOf(t, hub);
  await until(async () => (await term.screen()).includes("Working."), "working");
  await cutBeforeHistory(hub);
  await term.type("\x1b");
  await term.type("next task");
  await term.type("\r");
  for (let i = 0; i < 2; i++) hub.send({ history: [user("first")], open: true });
  await until(() => hub.asked.length === 2, "asked twice");
  for (const ack of hub.asked) hub.send({ ack, error: { message: NOT_OFFERED } });
  await until(() => hub.got.length >= 2, "the stop and the message");
  await settle();
  assert.deepEqual(hub.got.map(({ event }) => event.type), ["abort", "steer"]);
});

test("a question found before a kept stop is decided gives the waiting message back, and nothing is sent", async (t) => {
  const hub = await hubOf(t, { history: [user("first")], open: true });
  hub.tells = false;
  let controls;
  const { term } = await tuiOf(t, hub, { pausing: (handle) => (controls = handle) });
  await until(async () => (await term.screen()).includes("Working."), "working");
  await cutBeforeHistory(hub);
  await term.type("\x1b");
  await term.type("next task");
  await term.type("\r");
  hub.send({ history: [user("first")], open: true });
  await until(() => hub.asked.length === 1, "asked");
  controls.looking()({ pending: { kind: "question", question: "Which file?" } });
  await until(async () => (await term.screen()).includes("Which file?"), "question");
  await settle();
  const screen = await term.screen();
  assert.match(screen, /The stop was not sent: the run waits for your answer\./);
  assert.match(screen, /It is back in the editor\./);
  assert.equal(count(screen, "next task"), 1);
  assert.deepEqual(hub.got, []);
});

test("a run that never answers leaves a kept stop unsent after 5 s, and the waiting message goes", async (t) => {
  const hub = await hubOf(t, { history: [user("first")], open: true });
  hub.tells = false;
  const { term } = await tuiOf(t, hub);
  await until(async () => (await term.screen()).includes("Working."), "working");
  await cutBeforeHistory(hub);
  await term.type("\x1b");
  await term.type("next task");
  await term.type("\r");
  hub.send({ history: [user("first")], open: true });
  await until(() => hub.got.length === 1, "the waiting message");
  assert.deepEqual(hub.got[0].event, { type: "steer", message: "next task" });
  assert.ok((await term.screen()).includes(uncertainTurn));
});

test("without a kept stop a reconnect asks the run nothing, and the waiting message goes at the history", async (t) => {
  const hub = await hubOf(t, { history: [user("first")], open: true });
  hub.tells = false;
  const { term } = await tuiOf(t, hub);
  await until(async () => (await term.screen()).includes("Working."), "working");
  await cutBeforeHistory(hub);
  await term.type("next task");
  await term.type("\r");
  hub.send({ history: [user("first")], open: true });
  await until(() => hub.got.length === 1, "the waiting message");
  assert.deepEqual([hub.got[0].event, hub.asked], [{ type: "steer", message: "next task" }, []]);
});

for (const [kind, working, submitKey] of [["prompt", false, "\r"], ["steer", true, "\r"], ["follow_up", true, "\x1b\r"]]) test(`a refused ${kind} restores its text above words typed meanwhile and Enter sends it as a new message`, async (t) => {
  const hub = await hubOf(t, { history: HISTORY, open: working });
  hub.acks = false;
  const { term } = await tuiOf(t, hub);
  await until(async () => (await term.screen()).includes(working ? "Working." : "Fixed add"), "attached");
  await term.type("first message");
  await term.type(submitKey);
  await until(() => hub.got.length === 1, "sent");
  assert.deepEqual(hub.got[0].event, { type: kind, message: "first message" });
  await term.type("typed meanwhile");
  hub.send({ ack: hub.got[0].ack, error: { message: "agentrun: try again" } });
  const screen = await until(async () => ((text) => text.includes("agentrun: try again") && text)(await term.screen()), "the refusal");
  assert.doesNotMatch(screen, /Sending:/);
  assert.equal(count(screen, "first message"), 1, "restored text stands once");
  assert.ok(screen.indexOf("first message") < screen.indexOf("typed meanwhile"), `restored above words typed meanwhile\n${screen}`);
  await settle();
  assert.equal(hub.got.length, 1, "nothing is sent again by itself");
  await term.type("\r");
  await until(() => hub.got.length === 2, "sent again with Enter");
  assert.notEqual(hub.got[1].ack, hub.got[0].ack, "new message with new ack");
  assert.deepEqual(hub.got[1].event, { type: working ? "steer" : "prompt", message: "first message\ntyped meanwhile" });
});

test("two messages sent one after the other and both refused come back in the order they were sent, above words typed meanwhile", async (t) => {
  const hub = await hubOf(t, { history: HISTORY, open: true });
  hub.acks = false;
  const { term } = await tuiOf(t, hub);
  await until(async () => (await term.screen()).includes("Working."), "attached");
  for (const [n, words] of ["first words", "second words"].entries()) {
    await term.type(words);
    await term.type("\r");
    await until(() => hub.got.length === n + 1, `${words} sent`);
  }
  await term.type("draft");
  for (const { ack } of [...hub.got]) hub.send({ ack, error: { message: `agentrun: refused ${ack}` } });
  await until(async () => (await term.screen()).includes(`refused ${hub.got[1].ack}`), "both refused");
  await settle();
  assert.equal(hub.got.length, 2, "nothing is sent again by itself");
  await term.type("\r");
  await until(() => hub.got.length === 3, "sent with Enter");
  assert.deepEqual(hub.got[2].event, { type: "steer", message: "first words\nsecond words\ndraft" });
});

test("locally refused commands and a refused Esc do not restore text into the editor", async (t) => {
  const hub = await hubOf(t, { history: HISTORY, open: true });
  hub.acks = false;
  const { term } = await tuiOf(t, hub);
  await until(async () => (await term.screen()).includes("Working."), "working");
  await term.type("/model");
  await term.type("\r");
  await until(async () => (await term.screen()).replace(/\s+/g, " ").includes(NOT_OFFERED), "local refusal");
  await term.type("\r");
  await settle();
  assert.deepEqual(hub.got, [], "locally refused command was not restored");

  await term.type("\x1b");
  await until(() => hub.got.length === 1 && hub.got[0].event.type === "abort", "abort sent");
  hub.send({ ack: hub.got[0].ack, error: { message: "agentrun: cannot stop" } });
  await until(async () => (await term.screen()).includes("agentrun: cannot stop"), "abort refusal");
  await term.type("\r");
  await settle();
  assert.equal(hub.got.length, 1, "refused Esc did not restore anything into the editor");
});

test("a connection lost before the ack leaves the editor as it was", async (t) => {
  const hub = await hubOf(t);
  hub.acks = false;
  const { term } = await tuiOf(t, hub);
  await until(async () => (await term.screen()).includes("Fixed add"), "attached");
  await term.type("maybe taken");
  await term.type("\r");
  await until(() => hub.got.length === 1, "sent");
  await term.type("next draft");
  hub.drop(1006);
  const screen = await until(async () => ((text) => text.includes("may still have taken this message") && text)(await term.screen()), "disconnect notice");
  assert.doesNotMatch(screen, /maybe taken/, "the in-flight message is not restored");
  assert.equal(count(screen, "next draft"), 1, "words typed meanwhile remain in the editor");
  await until(() => hub.sockets.length === 2, "reconnected");
  await term.type("\r");
  await until(() => hub.got.length === 2, "only the draft is sent");
  assert.deepEqual(hub.got[1].event, { type: "prompt", message: "next draft" });
});

test("a message refused as the run ends stays in the editor without sending itself, and Enter once ended sends it once as the next message", async (t) => {
  const hub = await hubOf(t);
  hub.acks = false;
  let ended = false;
  const posts = [];
  const attach = async ({ send }) => {
    if (send) {
      posts.push(send);
      ended = false;
      return hub.attach();
    }
    return ended ? parkOf({ status: "completed" }) : hub.attach();
  };
  const { term } = await tuiOf(t, hub, { attach });
  await until(async () => (await term.screen()).includes("Fixed add"), "attached");
  await term.type("finish the report");
  await term.type("\r");
  await until(() => hub.got.length === 1, "sent");
  const refusal = "agentrun: the run ended before it took this message, so it was not sent. Send it again";
  hub.send({ ack: hub.got[0].ack, error: { message: refusal } });
  const afterRefusal = await until(async () => ((text) => text.replace(/\s+/g, " ").includes(refusal) && text)(await term.screen()), "the refusal");
  assert.doesNotMatch(afterRefusal, /Sending:/);
  assert.equal(count(afterRefusal, "finish the report"), 1, "the words are in the editor");
  await settle();
  assert.equal(hub.got.length, 1, "nothing goes out by itself");
  assert.equal(posts.length, 0);

  ended = true;
  hub.drop(1006);
  const parked = await until(async () => ((text) => text.includes("ended, send a message to continue") && text)(await term.screen()), "parked ended");
  assert.ok(parked.replace(/\s+/g, " ").includes("agentrun: the run has ended. Its conversation is kept; send a message to go on with it."));
  assert.equal(count(parked, "finish the report"), 1, "the words stay in the editor once ended");
  await settle();
  assert.equal(posts.length, 0, "still nothing goes out by itself");

  await term.type("\r");
  await until(() => posts.length === 1 && hub.sockets.length === 2, "Enter sends them once as the next message");
  await settle();
  assert.equal(posts.length, 1);
  assert.equal(posts[0].text, "finish the report");
  assert.equal(hub.got.length, 1, "not sent again over WebSocket");
});

for (const open of [true, false]) test("Esc targets " + (open ? "the turn before the command" : "the command alone") + " and a bash result is drawn once", async (t) => {
  const hub = await hubOf(t, { history: [], open });
  hub.acks = false;
  const { term } = await tuiOf(t, hub);
  await settle();
  await term.type("!git status");
  await term.type("\r");
  assert.equal(hub.got[0]?.event.type, "user_shell");
  const { event, ack } = hub.got[0];
  assert.equal(event.command, "git status");
  assert.match(await term.screen(), /\$ git status/);
  if (open) {
    await term.type("\x1b");
    assert.deepEqual(hub.got[1].event, { type: "abort" });
    hub.send({ ack: hub.got[1].ack });
    hub.live({ type: "agent_settled", aborted: true });
    await settle();
  }
  await term.type("\x1b");
  assert.deepEqual(hub.got.slice(1).map((f) => f.event.type), open ? ["abort", "abort_shell"] : ["abort_shell"]);
  assert.equal(hub.got.at(-1).event.id, event.id);
  const message = { role: "bashExecution", id: "server-1", command: event.command, output: "first line\n" + "more\n".repeat(30) + "last line", exitCode: 7 };
  hub.live({ type: "shell_started", request: event.id, id: message.id });
  const direct = { type: "shell_result", request: event.id, message };
  const echo = { type: "message_end", message };
  if (open) hub.live(echo, direct);
  else hub.live(direct, echo);
  hub.send({ ack });
  await until(async () => (await term.screen()).includes("(exit 7)"), "the nonzero exit");
  const preview = await term.screen();
  assert.equal(count(preview, "$ git status"), 1);
  assert.equal(count(preview, "last line"), 1);
  assert.doesNotMatch(preview, /first line/);
  await term.type("\x0f");
  await until(async () => (await term.screen()).includes("first line"), "expanded output");
  hub.history = { history: [message], open: false };
  hub.drop(1006);
  await until(() => hub.sockets.length === 2, "rejoin");
  await settle();
  assert.equal(count(await term.screen(), "$ git status"), 1);
});

test("a refused shell command is restored and never sent as text", async (t) => {
  const hub = await hubOf(t);
  hub.acks = false;
  const { term } = await tuiOf(t, hub);
  await until(async () => (await term.screen()).includes("Fixed"), "history");
  await term.type("!ls");
  await term.type("\r");
  assert.equal(hub.got[0]?.event.type, "user_shell");
  hub.send({ ack: hub.got[0].ack, error: { message: "Permission withdrawn" } });
  await until(async () => (await term.screen()).includes("Permission withdrawn"), "refusal");
  assert.match(await term.screen(), /!ls/);
  await term.type("\r");
  assert.deepEqual(hub.got.map((f) => f.event.type), ["user_shell", "user_shell"]);
});

test("a shell line stays in the editor while paused, disconnected or ended", () => {
  for (const mode of ["paused", "completed", "reconnecting"]) {
    const screen = new PiScreen({ terminal: terminal(), send: assert.fail, wake: assert.fail, post: assert.fail, runId: "test" });
    if (mode === "reconnecting") screen.detached(mode);
    else screen.pause(mode);
    screen.submit("!pwd", false);
    assert.equal(screen.editor.getText(), "!pwd");
    assert.equal(screen.queued, undefined);
  }
});

test("Esc stops a waiting message before the newest of two commands, and !! stays local", async (t) => {
  const hub = await hubOf(t, { history: [], open: false });
  hub.acks = false;
  const { term } = await tuiOf(t, hub);
  await settle();
  for (const line of ["!first", "!second", "queued"]) {
    await term.type(line);
    await term.type("\r");
  }
  assert.deepEqual(hub.got.map((f) => f.event.type), ["user_shell", "user_shell", "prompt"]);
  for (let i = 0; i < 3; i++) {
    await term.type("\x1b");
    hub.send({ ack: hub.got.at(-1).ack });
    await settle();
  }
  const [first, second, , ...stops] = hub.got;
  assert.deepEqual(stops.map((f) => f.event), [{ type: "abort" }, { type: "abort_shell", id: second.event.id }, { type: "abort_shell", id: first.event.id }]);
  await term.type("!!private");
  await term.type("\r");
  assert.equal(hub.got.length, 6);
  assert.match(await term.screen(), /cannot hide.*model/);
  assert.match(await term.screen(), /!!private/);
});

const MAYBE = "it may still have taken this message";
const HAS_IT = "agentrun: the run has your message.";
const goOn = { role: "user", content: "go on", timestamp: 9 };
const ended = { type: "message_end", message: goOn };
for (const [name, { before = [], sends = 1, after = [], live = [], warned, has }] of Object.entries({
  "the next conversation holds it": { after: [goOn], warned: 0, has: 1 },
  "it arrives live after the next conversation": { live: [ended, ended], warned: 1, has: 1 },
  "only an earlier message has the words": { before: [goOn], warned: 1, has: 0 },
  "the words came in through a trigger": { after: [{ ...goOn, origin: "trigger" }], live: [{ type: "message_end", message: { ...goOn, origin: "server" } }], warned: 1, has: 0 },
  "it only waits in the queue": { live: [{ type: "queue_update", steering: ["go on"], followUp: [] }], warned: 1, has: 0 },
  "one of two with the same words is there": { sends: 2, after: [goOn], warned: 1, has: 1 },
})) {
  test(`a message whose answer the cut took: ${name}`, async (t) => {
    let attaches = 0;
    const hub = await hubOf(t, () => ({ history: [...HISTORY, ...before, ...(attaches++ ? [...after, assistant([{ type: "text", text: "Drawn again." }])] : [])], open: false }));
    hub.acks = false;
    const { term } = await tuiOf(t, hub);
    await until(async () => (await term.screen()).includes("Fixed add"), "the history");
    for (let n = 1; n <= sends; n++) {
      await term.type("go on");
      await term.type("\r");
      await until(() => hub.got.length === n, "sent");
    }
    hub.drop(1006);
    await until(async () => (await term.screen()).includes("Drawn again."), "the second history");
    if (live.length) hub.live(...live);
    await settle();
    const screen = (await term.screen()).replace(/\s+/g, " ");
    assert.deepEqual([count(screen, MAYBE), count(screen, HAS_IT)], [warned, has]);
    // Typed again, it goes on the socket as any message does.
    await term.type("go on");
    await term.type("\r");
    await until(() => hub.got.length === sends + 1, "sent again");
  });
}

test("a conversation drawn before the lost answer is told says the run has the message, with no warning", async () => {
  let lose;
  const screen = new PiScreen({ terminal: terminal(), runId: "run-1", send: () => new Promise((resolve) => (lose = resolve)) });
  screen.frame({ history: [] });
  screen.submit("go on");
  screen.frame({ history: [goOn] });
  lose({ disconnected: true, lostAck: true, error: { message: MAYBE } });
  await settle(0);
  assert.deepEqual([count(chatText(screen), MAYBE), count(chatText(screen), HAS_IT)], [0, 1]);
});

test("a long connection keeps none of the messages the run took and drew", async () => {
  const screen = new PiScreen({ terminal: terminal(), runId: "run-1", send: async () => ({}) });
  screen.frame({ history: [] });
  for (const text of ["one", "two", "three", "two"]) {
    screen.submit(text);
    await settle(0);
    assert.deepEqual(screen.out.map((one) => one.text), [text], "the ones before it are done with");
    screen.frame({ message: { type: "message_end", message: { role: "user", content: [{ type: "text", text }] } } });
  }
});

const lose = { disconnected: true, lostAck: true, error: { message: MAYBE } };
const refuse = { error: { message: "agentrun: refused" } };
const old = { history: [goOn] };
for (const [name, steps] of Object.entries({
  "a refused one ahead of it is not waited for": [{ history: [] }, "send", "send", [0, refuse], [1, lose], old, [0, 1]],
  "one already told as lost is not ahead of it": [{ history: [] }, "send", [0, lose], { history: [] }, "send", [1, lose], old, [0, 1]],
  "sent under an unread history, an earlier copy is not it": [old, { error: "unread" }, "send", [0, lose], old, [1, 0], { message: ended }, [1, 1]],
})) {
  test(`a message whose answer was lost: ${name}`, async () => {
    const answers = [];
    const screen = new PiScreen({ terminal: terminal(), runId: "run-1", send: () => new Promise((resolve) => answers.push(resolve)) });
    for (const step of steps) {
      if (step === "send") screen.submit("go on");
      else if (!Array.isArray(step)) screen.frame(step);
      else if (typeof step[1] === "number") assert.deepEqual([count(chatText(screen), MAYBE), count(chatText(screen), HAS_IT)], step);
      else {
        if (step[1] === lose) screen.detached("reconnecting");
        answers[step[0]](step[1]);
        await settle(0);
      }
    }
  });
}

const bashResult = (id) => ({ role: "bashExecution", command: "npm test", id, output: "done\n", exitCode: 0 });
const shellLost = "The connection was lost while \x60npm test\x60 ran. Its result appears here if it ran.";
for (const [name, { started = true, after, live, warns }] of Object.entries({
  "the earlier copy alone is present": { after: ["old"], warns: 1 },
  "another command has the same text": { after: ["old", "other"], warns: 1 },
  "the matching id is present": { after: ["old", "mine"], warns: 0 },
  "the matching id arrives with the live frames": { after: ["old"], live: true, warns: 0 },
  "before the id arrived, only the earlier copy is present": { started: false, after: ["old"], warns: 1 },
  "before the id arrived, both copies are present": { started: false, after: ["old", "mine"], warns: 0 },
})) test("lost shell reply when " + name, async () => {
  let sent;
  const screen = new PiScreen({ terminal: terminal(), runId: "run-1", send: (event) => (sent = event, new Promise(() => {})) });
  screen.frame({ history: [bashResult("old")] });
  screen.submit("!npm test");
  if (started) screen.frame({ message: { type: "shell_started", request: sent.id, id: "mine" } });
  screen.detached("reconnecting");
  screen.frame({ history: after.map(bashResult) });
  if (live) screen.frame({ message: { type: "message_end", message: bashResult("mine") } });
  await settle();
  assert.equal(count(chatText(screen), shellLost), warns);
  screen.frame({ history: after.map(bashResult) });
  await settle();
  assert.equal(count(chatText(screen), shellLost), 0, "only once");
});

test("lost shell reply after Esc gives one command warning and no message warning", async (t) => {
  const hub = await hubOf(t);
  hub.acks = false;
  const { term } = await tuiOf(t, hub);
  await until(async () => (await term.screen()).includes("Fixed add"), "attached");
  await term.type("!npm test");
  await term.type("\r");
  await term.type("\x1b");
  assert.equal(hub.got[1].event.type, "abort_shell");
  hub.history = { history: [user("joined again")], open: false };
  hub.drop(1006);
  await until(async () => (await term.screen()).includes("joined again"), "new history");
  await settle();
  const text = (await term.screen()).replace(/\s+/g, " ");
  assert.equal(count(text, MAYBE), 0);
  assert.equal(count(text, shellLost), 1);
  assert.equal(hub.got.length, 2);
});

test("shell input explains attaching and a stop still on its way", () => {
  const screen = new PiScreen({ terminal: terminal(), runId: "run-1", send: assert.fail });
  screen.submit("!pwd");
  assert.equal(screen.editor.getText(), "!pwd");
  assert.match(chatText(screen), /still attaching/);
  screen.editor.setText("");
  screen.frame({ history: [] });
  screen.stopRequest = { kept: true };
  screen.submit("!pwd");
  assert.equal(screen.editor.getText(), "!pwd");
  assert.match(chatText(screen), /stop is still on its way/);
  assert.doesNotMatch(chatText(screen), /disconnected/);
});

test("shell input recalls only locally typed commands, including a refusal", async () => {
  const screen = new PiScreen({ terminal: terminal(), runId: "run-1", send: async () => refuse });
  screen.frame({ history: [goOn, bashResult("theirs")] });
  screen.submit("!pwd");
  await settle(0);
  assert.equal(screen.editor.getText(), "!pwd");
  screen.editor.setText("");
  screen.frame({ history: [goOn, bashResult("theirs")] });
  screen.editor.handleInput("\x1b[A");
  assert.equal(screen.editor.getText(), "!pwd");
  screen.editor.handleInput("\x1b[A");
  assert.equal(screen.editor.getText(), "go on");
});

test("shell input recalls a successful command and reports a refused stop", async (t) => {
  const hub = await hubOf(t);
  hub.acks = false;
  const { term } = await tuiOf(t, hub);
  await until(async () => (await term.screen()).includes("Fixed add"), "attached");
  await term.type("!npm test");
  await term.type("\r");
  const { event, ack } = hub.got[0];
  await term.type("\x1b");
  assert.equal(hub.got[1].event.type, "abort_shell");
  hub.send({ ack: hub.got[1].ack, error: { message: "Stop refused" } });
  await until(async () => (await term.screen()).includes("Stop refused"), "refusal");
  hub.live({ type: "shell_result", request: event.id, message: bashResult("mine") });
  hub.send({ ack });
  await until(async () => (await term.screen()).includes("done"), "completed");
  await term.type("\x1b[A");
  await term.type("\r");
  assert.equal(hub.got[2].event.type, "user_shell");
  assert.equal(hub.got[2].event.command, "npm test");
});

const NOT_SENT_LINE = "Your message was not sent.";
const promises = /(Waking the run|Attaching|Reconnecting): your message is sent/;

/** The TUI on `hub`, its run paused, and every dial after the first held until `back()`. */
async function resting(t, hub) {
  let back;
  const gate = new Promise((resolve) => (back = resolve));
  const wakes = [];
  const on = await tuiOf(t, hub, { attach: async ({ wake }) => { if (wakes.push(wake) > 1) await gate; return hub.attach(); } });
  await until(async () => (await on.term.screen()).includes("Fixed add"), "the history");
  hub.drop(1000, "the run is paused");
  await until(async () => (await on.term.screen()).includes(PAUSED_FOOTER), "the paused footer");
  return { ...on, wakes, back: async () => { back(); await until(() => hub.sockets.length === 2, "the run back"); await settle(); } };
}

/** `words` stand in the editor: once, below the line that says they were not sent, and no line promises them. */
async function givenBack(term, words) {
  const screen = await term.screen();
  assert.equal(count(screen, NOT_SENT_LINE), 1, screen);
  assert.equal(count(screen, words), 1, screen);
  assert.ok(screen.indexOf(NOT_SENT_LINE) < screen.indexOf(words), screen);
  assert.doesNotMatch(screen, promises);
}

test("Esc takes back a message that waits for a paused run to wake: the run is sent nothing, and the words, sent again, go once", async (t) => {
  const hub = await hubOf(t);
  const { term, wakes, back } = await resting(t, hub);
  await term.type("wake and do it");
  await term.type("\r");
  await until(() => wakes.length === 2, "the wake's dial");
  await term.type("\x1b");
  await term.type("\x1b");
  await givenBack(term, "wake and do it");
  await back();
  assert.deepEqual(hub.got, [], "no prompt and no abort");
  assert.deepEqual(wakes, [false, true], "the dial that was begun goes on");
  await givenBack(term, "wake and do it");
  await term.type("\r");
  await until(() => hub.got.length === 1, "the message");
  await settle();
  assert.deepEqual(hub.got.map(({ event }) => event), [{ type: "prompt", message: "wake and do it" }]);
  // Sent on the socket, it is stopped by an abort, as before.
  await term.type("\x1b");
  await term.type("\x1b");
  await settle();
  assert.deepEqual(hub.got.map(({ event }) => event.type), ["prompt", "abort"]);
});

test("after Esc took a waiting message back, another one typed and sent is the only one that goes", async (t) => {
  const hub = await hubOf(t);
  const { term, back } = await resting(t, hub);
  await term.type("the first words");
  await term.type("\r");
  await term.type("\x1b");
  await term.type("\x03");
  await term.type("the second words");
  await term.type("\r");
  await back();
  assert.deepEqual(hub.got.map(({ event }) => event), [{ type: "prompt", message: "the second words" }]);
  assert.ok(!(await term.screen()).includes(NOT_SENT_LINE), "the line of the first is not said over the second");
});

test("a message taken back comes back whole, above what was typed meanwhile", async (t) => {
  const hub = await hubOf(t);
  const { term, back } = await resting(t, hub);
  const lines = Array.from({ length: 30 }, (_, i) => `line ${i + 1}`).join("\n");
  await term.type(`\x1b[200~${lines}\x1b[201~`);
  await term.type("\r");
  await term.type("typed meanwhile");
  await term.type("\x1b");
  await back();
  assert.deepEqual(hub.got, []);
  await term.type("\r");
  await until(() => hub.got.length === 1, "the editor's words");
  assert.equal(hub.got[0].event.message, `${lines}\ntyped meanwhile`);
});

test("Esc takes back a message that waits for the first attach; an open command list takes the Esc first", async (t) => {
  const hub = await hubOf(t);
  let open;
  const gate = new Promise((resolve) => (open = resolve));
  const { term, result } = await tuiOf(t, hub, { attach: async () => (await gate, hub.attach()) });
  await term.type("start here");
  await term.type("\r");
  await term.type("/");
  await term.type("\x1b");
  assert.match(await term.screen(), /Attaching: your message is sent once the run is there\./, "the list's Esc");
  await term.type("\x1b");
  assert.doesNotMatch(await term.screen(), promises);
  assert.equal(count(await term.screen(), NOT_SENT_LINE), 1);
  open();
  await until(async () => (await term.screen()).includes("Fixed add"), "the history");
  await settle();
  assert.deepEqual(hub.got, []);
  await term.type("\x03");
  await term.type("\x04");
  assert.deepEqual(await result, { left: "quit" }, "nothing is said unsent");
});

for (const sent of [false, true]) test(`during a reconnect the first Esc stops ${sent ? "the message just sent" : "the running turn"}, the next takes the waiting line back`, async (t) => {
  const hub = await hubOf(t, { history: [user("first")], open: !sent });
  const { term } = await tuiOf(t, hub);
  await until(async () => (await term.screen()).includes(sent ? "first" : "Working."), "attached");
  if (sent) {
    await term.type("new task");
    await term.type("\r");
    await until(() => hub.got.length === 1, "prompt");
  }
  await cutBeforeHistory(hub);
  await term.type("waiting line");
  await term.type("\r");
  await term.type("\x1b");
  assert.ok((await term.screen()).includes(keptStop));
  assert.match(await term.screen(), promises, "one Esc stops one thing");
  await term.type("\x1b");
  await term.type("\x1b");
  assert.ok((await term.screen()).includes(keptStop), "the stop stays kept");
  await givenBack(term, "waiting line");
  hub.send(sent ? { history: [user("first"), user("new task")], open: true } : { history: [user("first")], open: true });
  await decided(term, hub, undefined, sent ? 2 : 1);
  await settle();
  assert.deepEqual(hub.got.map(({ event }) => event.type), sent ? ["prompt", "abort"] : ["abort"]);
  assert.equal(count(await term.screen(), NOT_SENT_LINE), 1, "still said once the history is drawn");
});

test("Esc takes back a waiting line while a kept stop is being decided", async (t) => {
  const hub = await hubOf(t, { history: [user("first")], open: true });
  hub.tells = false;
  const { term } = await tuiOf(t, hub);
  await until(async () => (await term.screen()).includes("Working."), "working");
  await cutBeforeHistory(hub);
  await term.type("\x1b");
  await term.type("waiting line");
  await term.type("\r");
  hub.send({ history: [user("first")], open: true });
  await until(() => hub.asked.length === 1, "asked");
  await term.type("\x1b");
  hub.tell();
  await until(() => hub.got.length === 1, "the stop");
  await settle();
  assert.deepEqual(hub.got.map(({ event }) => event), [{ type: "abort" }]);
  assert.equal(count(await term.screen(), NOT_SENT_LINE), 1);
});

const unreadLine = "agentrun: the run's conversation could not be read: attach again";
const unreadFrame = { history: [], open: false, error: unreadLine };
const whole = { history: HISTORY, open: false, model: "claude-sonnet-5-5" };
/** A history for `hubOf`: each of `frames` for one connection in turn, the last one for all after it. */
const inTurn = (...frames) => () => (frames.length > 1 ? frames.shift() : frames[0]);

/** A dial for `tuiOf`: the one numbered `from` (the first is 1) and each after it waits for `go()`. `dials` counts them. */
function heldDial(hub, from = 2) {
  const gates = [];
  const dial = { dials: 0, go: () => gates.shift()() };
  dial.attach = async () => {
    if (++dial.dials >= from) await new Promise((resolve) => gates.push(resolve));
    return hub.attach();
  };
  dial.waiting = (n) => until(() => dial.dials === n && gates.length, `dial ${n}`);
  return dial;
}

test("a history that could not be read is read again on a new connection, and its line is never drawn", async (t) => {
  const hub = await hubOf(t, inTurn(unreadFrame, whole));
  const { term } = await tuiOf(t, hub);
  await until(async () => (await term.screen()).includes("Fixed add"), "the history");
  await settle();
  assert.equal(hub.sockets.length, 2);
  assert.deepEqual(hub.closes, [1000]);
  assert.ok(!(await term.screen()).includes(unreadLine), await term.screen());
});

test("an unread frame on a connection that drew its conversation leaves the talk on the screen until the next one is drawn", async (t) => {
  const hub = await hubOf(t, inTurn(whole, { history: [user("read again")], open: false }));
  const dial = heldDial(hub);
  const { term } = await tuiOf(t, hub, { attach: dial.attach });
  await until(async () => (await term.screen()).includes("Fixed add"), "the history");
  hub.send(unreadFrame);
  await dial.waiting(2);
  // Nothing the run says behind it is drawn: what it missed is in the next history.
  hub.live({ type: "message_end", message: user("said behind it") });
  await settle();
  const screen = await term.screen();
  assert.ok(screen.includes("Fixed add") && screen.includes("reconnecting"), screen);
  assert.ok(!screen.includes(unreadLine) && !screen.includes("said behind it"), screen);
  dial.go();
  await until(async () => (await term.screen()).includes("read again"), "the next history");
  assert.ok(!(await term.screen()).includes("reconnecting"));
});

test("a history unread every time is dialed for three more times, then said as it is, and the terminal takes a message", async (t) => {
  const hub = await hubOf(t, unreadFrame);
  const dial = heldDial(hub);
  const { term } = await tuiOf(t, hub, { attach: dial.attach });
  for (let n = 2; n <= 4; n++) {
    await dial.waiting(n);
    const screen = await term.screen();
    assert.ok(screen.includes("attaching") && !screen.includes(unreadLine), screen);
    dial.go();
  }
  await until(async () => (await term.screen()).includes(unreadLine), "the line");
  await settle(400);
  assert.equal(dial.dials, 4);
  assert.equal(hub.sockets.length, 4);
  assert.equal(hub.sockets.at(-1).readyState, 1, "stays connected");
  await term.type("are you there");
  await term.type("\r");
  await until(() => hub.got.length === 1, "the message");
  assert.deepEqual(hub.got[0].event, { type: "prompt", message: "are you there" });
});

test("a history that was read sets the count of tries back", async (t) => {
  const hub = await hubOf(t, inTurn(unreadFrame, unreadFrame, whole, unreadFrame));
  const { term } = await tuiOf(t, hub);
  await until(async () => (await term.screen()).includes("Fixed add"), "the history");
  hub.send(unreadFrame);
  await until(async () => (await term.screen()).includes(unreadLine), "the line after the last try");
  assert.equal(hub.sockets.length, 6, "three, then three more");
});

for (const last of [false, true]) test(`a line typed while an unread history is read again goes in once, after ${last ? "the last try" : "the history that was read"}`, async (t) => {
  const hub = await hubOf(t, last ? unreadFrame : inTurn(unreadFrame, whole));
  const dial = heldDial(hub);
  const { term } = await tuiOf(t, hub, { attach: dial.attach });
  await dial.waiting(2);
  await term.type("typed meanwhile");
  await term.type("\r");
  assert.match(await term.screen(), /Attaching: your message is sent once the run is there\./);
  for (let n = 2; n <= (last ? 4 : 2); n++) {
    await dial.waiting(n);
    assert.deepEqual(hub.got, []);
    dial.go();
  }
  await until(() => hub.got.length, "the message");
  await settle();
  assert.deepEqual(hub.got.map(({ event }) => event), [{ type: "prompt", message: "typed meanwhile" }]);
});

test("Esc while an unread history is read again takes the typed line back, and the tries go on", async (t) => {
  const hub = await hubOf(t, inTurn(unreadFrame, whole));
  const dial = heldDial(hub);
  const { term } = await tuiOf(t, hub, { attach: dial.attach });
  await dial.waiting(2);
  await term.type("typed meanwhile");
  await term.type("\r");
  await term.type("\x1b");
  await givenBack(term, "typed meanwhile");
  dial.go();
  await until(async () => (await term.screen()).includes("Fixed add"), "the history");
  await settle();
  assert.deepEqual(hub.got, [], "no prompt and no abort");
  await givenBack(term, "typed meanwhile");
});

for (const ended of [false, true]) test(`a run found ${ended ? "ended" : "paused"} between two tries rests, is dialed no more by itself and is not woken`, async (t) => {
  const hub = await hubOf(t, inTurn(unreadFrame, whole));
  const wakes = [];
  const attach = async ({ wake }) => {
    if (wakes.push(wake) !== 2) return hub.attach();
    return ended ? { park: "completed", notice: "agentrun: the run has ended." } : undefined;
  };
  const { term } = await tuiOf(t, hub, { attach });
  await until(async () => (await term.screen()).includes(ended ? "ended, send a message to continue" : PAUSED_FOOTER), "at rest");
  await settle(400);
  assert.deepEqual(wakes, [false, false]);
  assert.ok(!(await term.screen()).includes(unreadLine));
  if (ended) return;
  await term.type("\r");
  await until(async () => (await term.screen()).includes("Fixed add"), "the history after the wake");
  assert.deepEqual(wakes, [false, false, true]);
});

test("a read that says the run paused while its history is read again is followed by no dial", async (t) => {
  const hub = await hubOf(t, inTurn(unreadFrame, whole));
  const { term, wakes, paused, read } = await pausable(t, hub, { redialMs: 400 });
  await until(() => hub.closes.length === 1, "the unread connection let go");
  read({ status: "input_required", idle_paused: true });
  await paused();
  await settle(1200);
  assert.deepEqual(wakes, [false]);
  await term.type("\r");
  await until(async () => (await term.screen()).includes("Fixed add"), "the history after the wake");
  assert.deepEqual(wakes, [false, true]);
});

test("a command not answered yet is waited for before the connection of an unread history is closed", async (t) => {
  const hub = await hubOf(t, inTurn(whole, { history: [...HISTORY, user("small task")], open: false }));
  hub.acks = false;
  const { term } = await tuiOf(t, hub);
  await until(async () => (await term.screen()).includes("Fixed add"), "the history");
  await term.type("small task");
  await term.type("\r");
  await until(() => hub.got.length === 1, "sent");
  hub.send(unreadFrame);
  await settle(400);
  assert.equal(hub.sockets.length, 1, "not closed under the command");
  assert.deepEqual(hub.closes, []);
  hub.send({ ack: hub.got[0].ack });
  await until(() => hub.sockets.length === 2, "the next dial");
  await settle();
  assert.doesNotMatch(await term.screen(), /may still have taken this message/);
  assert.equal(hub.got.length, 1);
});

test("a command never answered holds the connection of an unread history for 5 s, then is said maybe taken", async (t) => {
  const hub = await hubOf(t, inTurn(whole, { history: [user("read again")], open: false }));
  hub.acks = false;
  const { term } = await tuiOf(t, hub);
  await until(async () => (await term.screen()).includes("Fixed add"), "the history");
  await term.type("small task");
  await term.type("\r");
  await until(() => hub.got.length === 1, "sent");
  const from = Date.now();
  hub.send(unreadFrame);
  await until(() => hub.sockets.length === 2, "the next dial");
  assert.ok(Date.now() - from >= 4_900, `${Date.now() - from} ms`);
  await until(async () => (await term.screen()).replace(/\s+/g, " ").includes("may still have taken this message"), "said");
});

for (const last of [false, true]) test(`a kept stop stays kept through the tries and is decided ${last ? "as for an unread conversation after the last one" : "on the history that was read"}`, async (t) => {
  const open = { history: [user("first")], open: true };
  const unread = { ...unreadFrame, open: true };
  const hub = await hubOf(t, last ? inTurn(open, unread) : inTurn(open, unread, open));
  const dial = heldDial(hub);
  const { term } = await tuiOf(t, hub, { attach: dial.attach });
  await until(async () => (await term.screen()).includes("Working."), "working");
  hub.send(unread);
  await dial.waiting(2);
  await term.type("\x1b");
  assert.ok((await term.screen()).includes(keptStop));
  for (let n = 2; n <= (last ? 4 : 3); n++) {
    await dial.waiting(n);
    assert.ok((await term.screen()).includes(keptStop), "still kept");
    assert.deepEqual(hub.got, []);
    dial.go();
  }
  await decided(term, hub, last ? uncertainTurn : undefined, 1);
  await settle();
  assert.deepEqual(hub.got.map(({ event }) => event.type), last ? [] : ["abort"]);
});

test("a kept stop asked about on a connection whose history then goes unread is not decided there", async (t) => {
  const open = { history: [user("first")], open: true };
  const hub = await hubOf(t, open);
  hub.tells = false;
  const { term } = await tuiOf(t, hub);
  await until(async () => (await term.screen()).includes("Working."), "working");
  await cutBeforeHistory(hub);
  await term.type("\x1b");
  hub.history = open;
  hub.send(open);
  await until(() => hub.asked.length === 1, "asked");
  hub.send({ ...unreadFrame, open: true });
  await settle();
  hub.tell();
  await until(() => hub.asked.length === 2, "asked on the next connection");
  assert.deepEqual(hub.got, []);
  assert.ok((await term.screen()).includes(keptStop));
  hub.tell();
  await until(() => hub.got.length === 1, "the stop");
  assert.deepEqual(hub.got[0].event, { type: "abort" });
});

async function runningShell(t) {
  const hub = await hubOf(t, inTurn(whole, { history: [user("back online")], open: false }));
  hub.acks = false;
  const dial = heldDial(hub);
  const { term } = await tuiOf(t, hub, { attach: dial.attach });
  await until(async () => (await term.screen()).includes("Fixed add"), "the history");
  await term.type("!npm test");
  await term.type("\r");
  await until(() => hub.got.length === 1, "the command");
  const { event } = hub.got[0];
  assert.equal(event.type, "user_shell");
  hub.live({ type: "shell_started", request: event.id, id: "mine" });
  return { hub, term, dial };
}

const unknownShell = "The connection was lost. The result is not known here yet.";

test("a running shell survives an unread history as one warning below the next history", async (t) => {
  const { hub, term, dial } = await runningShell(t);
  hub.send(unreadFrame);
  await dial.waiting(2);
  dial.go();
  await until(async () => (await term.screen()).includes("back online"), "the new history");
  await settle();
  const screen = await term.screen();
  assert.equal(count(screen, shellLost), 1);
  assert.ok(screen.indexOf(shellLost) > screen.indexOf("back online"));
  assert.ok(!screen.includes(unknownShell));
  assert.equal(hub.got.length, 1);
});

test("a running shell shows the lost connection inside its box until history arrives", async (t) => {
  const { hub, term, dial } = await runningShell(t);
  hub.drop(1006);
  await dial.waiting(2);
  const screen = await term.screen();
  const box = screen.slice(screen.lastIndexOf("$ npm test")).split(/─{3,}/)[0];
  assert.ok(box.includes(unknownShell), box);
  assert.ok(!box.includes("Running..."));
  dial.go();
  await until(async () => (await term.screen()).includes("back online"), "the new history");
  assert.ok(!(await term.screen()).includes(unknownShell));
});

test("a running shell lost before Esc leaves the queued line in the editor and one warning after reconnect", async (t) => {
  const { hub, term, dial } = await runningShell(t);
  hub.drop(1006);
  await dial.waiting(2);
  await term.type("keep this draft");
  await term.type("\r");
  await term.type("\x1b");
  await givenBack(term, "keep this draft");
  dial.go();
  await until(async () => (await term.screen()).includes("back online"), "the new history");
  await settle();
  await givenBack(term, "keep this draft");
  const screen = await term.screen();
  assert.equal(count(screen, shellLost), 1);
  assert.ok(screen.indexOf(shellLost) > screen.indexOf("back online"));
  assert.deepEqual(hub.got.map(({ event }) => event.type), ["user_shell"]);
});

test("a shell ended by a signal is marked separately from an unknown exit", () => {
  const screen = new PiScreen({ terminal: terminal(), runId: "run-1", send: assert.fail });
  screen.frame({ history: [{ ...bashResult("unknown"), exitCode: undefined }] });
  assert.doesNotMatch(chatText(screen), /ended by a signal/);
  const message = { ...bashResult("signal"), output: "partial", exitCode: null };
  screen.frame({ message: { type: "message_end", message } });
  assert.match(chatText(screen), /partial\n\[ended by a signal\]/);
  screen.frame({ history: [message] });
  assert.equal(count(chatText(screen), "[ended by a signal]"), 1);
});

test("leaving while a command runs doesn't say that the connection was lost", async () => {
  const screen = new PiScreen({ terminal: terminal(), runId: "run-1", send: () => new Promise(() => {}) });
  screen.start();
  screen.frame({ history: [] });
  screen.submit("!npm test");
  await screen.stop();
  assert.match(chatText(screen), /\$ npm test\n.*The terminal closed before the result came\./s);
  assert.doesNotMatch(chatText(screen), /connection was lost/);
});

test("the words about a command left running are drawn before the screen stops", async () => {
  const term = { ...terminal(), drainInput: () => new Promise((resolve) => setTimeout(resolve, 50)) };
  let raw = "";
  const write = term.write;
  term.write = (data) => { raw += data; write(data); };
  const screen = new PiScreen({ terminal: term, runId: "run-1", send: () => new Promise(() => {}) });
  screen.start();
  screen.frame({ history: [] });
  screen.submit("!npm test");
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.match(raw, /npm test/);
  await screen.stop();
  assert.match(raw, /The terminal closed before the result came\./);
});
