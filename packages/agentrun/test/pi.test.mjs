// `agentrun pi` (EXPERIMENTAL): a pane whose session is pi's (`pi --mode rpc` on the runner), drawn here with pi's own
// components. The TUI (lib/pi-tui.mjs) runs in this process on a terminal of the test's, against a stand-in of the attach
// route: a WebSocket behind the session's token, piped to a real pi in RPC mode (the pinned one this package depends
// on) whose model is a loopback gateway. What the person types reaches pi as its RPC commands, pi's events are drawn,
// an extension's dialog is answered, a dropped connection is attached again (what was typed meanwhile kept), and
// leaving leaves the session running for the next TUI, which draws it whole.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { dirname, join } from "node:path";
import { mock, test } from "node:test";
import { fileURLToPath } from "node:url";
import { WebSocketServer } from "ws";
import { runLocal } from "../lib/cli.mjs";
import { paneUp } from "../lib/pane.mjs";
import { PI, piPane } from "../lib/pi.mjs";
import { applyAssistantEvent, commandFor, DIALOG_CLOSED, footerLine, PiScreen, runPiTui, SESSION_STATUS, usageLine } from "../lib/pi-tui.mjs";
import { cli, scratch } from "./support.mjs";
import { checkout, paneOf, projectServer as projectServerOf, silentServer } from "./pane-support.mjs";

const TOKEN = "pi-test-token-0123456789";
const PI_CLI = join(dirname(fileURLToPath(import.meta.resolve("@earendil-works/pi-coding-agent"))), "bundle", "cli.js");
/** AgentRun's own extension of a pane's pi (serve's runner/pi-pane-extension.ts), in the server's dist. */
const PANE_EXTENSION = join(dirname(fileURLToPath(import.meta.resolve("@parcha/agentrun-serve"))), "runner", "pi-pane-extension.js");
/** The runner's front of a pane's pi (serve's runner/pi-attach.ts), in the server's dist. */
const PI_ATTACH = join(dirname(fileURLToPath(import.meta.resolve("@parcha/agentrun-serve"))), "runner", "pi-attach.js");

test("the TUI's pi modules are its own dependencies, at the version the server's runners run, its session-switch key is the pane extension's, and its dialog-closed line the front's", async () => {
  const { readFileSync } = await import("node:fs");
  const own = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).dependencies;
  const serve = JSON.parse(readFileSync(new URL("../../serve/package.json", import.meta.url), "utf8")).dependencies;
  const pi = JSON.parse(readFileSync(new URL("../package.json", import.meta.resolve("@earendil-works/pi-coding-agent")), "utf8"));
  assert.equal(own["@earendil-works/pi-coding-agent"], serve["@earendil-works/pi-coding-agent"], "the pi the server runs");
  assert.equal(own["@earendil-works/pi-tui"], pi.dependencies["@earendil-works/pi-tui"], "the pi-tui that pi draws with");
  const { pathToFileURL } = await import("node:url");
  assert.equal(SESSION_STATUS, (await import(pathToFileURL(PANE_EXTENSION).href)).SESSION_STATUS);
  assert.equal(DIALOG_CLOSED, (await import(pathToFileURL(PI_ATTACH).href)).DIALOG_CLOSED);
});

async function until(check, what, ms = 30_000) {
  const end = Date.now() + ms;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

/** A terminal of the test's: what is written to it kept (its escapes cut), keys typed into it with `type`. */
function terminal() {
  let input;
  let written = "";
  return {
    start: (onInput) => void (input = onInput),
    stop: () => undefined,
    drainInput: async () => undefined,
    write: (data) => void (written += data),
    get columns() { return 110; },
    get rows() { return 60; },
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
    type: (keys) => input(keys),
    // eslint-disable-next-line no-control-regex
    text: () => written.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(\x07|\x1b\\)|\x1b[@-Z\\-_]/g, ""),
  };
}

/** A loopback Responses gateway: a bash call for the last user text's `RUN:<command>`; for `SLOW`, nothing until the
 *  request is aborted; else "Answer N.". Each request's last user text is kept, and in `bodies` its whole body. */
async function gateway(t) {
  const asked = [];
  const bodies = [];
  const gw = createServer(async (req, res) => {
    // Only a model request is one: a GET of another process's (a probe of new loopback listeners) is not kept.
    if (req.method !== "POST") return void res.writeHead(404).end();
    let text = "";
    for await (const chunk of req) text += chunk;
    const body = JSON.parse(text || "{}");
    bodies.push(text);
    const input = Array.isArray(body.input) ? body.input : [];
    const last = input.at(-1);
    asked.push(JSON.stringify(last ?? ""));
    const n = asked.length;
    if (/SLOW/.test(asked.at(-1)) && last?.type !== "function_call_output") {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(`event: response.created\ndata: ${JSON.stringify({ type: "response.created", response: { id: `r${n}`, object: "response", status: "in_progress", output: [] } })}\n\n`);
      return;
    }
    const run = last?.type !== "function_call_output" ? /RUN:([^"\\]*)/.exec(asked.at(-1)) : null;
    const events = [{ type: "response.created", response: { id: `r${n}`, object: "response", status: "in_progress", output: [] } }];
    let item;
    if (run) {
      item = { type: "function_call", id: `fc_${n}`, call_id: `call_${n}`, name: "bash", arguments: JSON.stringify({ command: run[1] }), status: "completed" };
      events.push({ type: "response.output_item.added", output_index: 0, item: { ...item, arguments: "" } });
      events.push({ type: "response.function_call_arguments.delta", output_index: 0, item_id: item.id, delta: item.arguments });
      events.push({ type: "response.function_call_arguments.done", output_index: 0, item_id: item.id, arguments: item.arguments });
    } else {
      const said = `Answer ${n}.`;
      item = { type: "message", id: `msg_${n}`, role: "assistant", status: "completed", content: [{ type: "output_text", text: said, annotations: [] }] };
      events.push({ type: "response.output_item.added", output_index: 0, item: { ...item, content: [], status: "in_progress" } });
      events.push({ type: "response.content_part.added", output_index: 0, item_id: item.id, content_index: 0, part: { type: "output_text", text: "", annotations: [] } });
      for (const word of said.split(/(?<= )/)) events.push({ type: "response.output_text.delta", output_index: 0, item_id: item.id, content_index: 0, delta: word });
      events.push({ type: "response.output_text.done", output_index: 0, item_id: item.id, content_index: 0, text: said });
      events.push({ type: "response.content_part.done", output_index: 0, item_id: item.id, content_index: 0, part: { type: "output_text", text: said, annotations: [] } });
    }
    events.push({ type: "response.output_item.done", output_index: 0, item });
    events.push({ type: "response.completed", response: { id: `r${n}`, object: "response", status: "completed", output: [item], usage: { input_tokens: 100, output_tokens: 10, total_tokens: 110, input_tokens_details: { cached_tokens: 0 }, output_tokens_details: { reasoning_tokens: 0 } } } });
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end(events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""));
  });
  await new Promise((resolve) => gw.listen(0, "127.0.0.1", resolve));
  t.after(() => (gw.closeAllConnections(), new Promise((resolve) => gw.close(resolve))));
  return { origin: `http://127.0.0.1:${gw.address().port}`, asked, bodies };
}

/** An extension with a command that asks a pick and says the answer. */
const PICK_EXTENSION = `export default function (pi) {
  pi.registerCommand("pick", { description: "pick a colour", handler: async (_args, ctx) => {
    const picked = await ctx.ui.select("Pick one", ["red", "blue"]);
    ctx.ui.notify("picked " + picked, "info");
  } });
}
`;

/** The attach route's stand-in: GET /v2/runs/run-7/attach/pi, a WebSocket behind TOKEN, each frame a line to a real
 *  pi's stdin and each line of its stdout a frame to every client. `drop()` closes every client and refuses the next
 *  attaches for `ms`. The commands clients sent and the attaches it took are kept. */
async function pane(t, dir, { extensions = [] } = {}) {
  const { origin } = t.gw;
  const agent = join(dir, "agent");
  const work = join(dir, "work");
  mkdirSync(agent, { recursive: true });
  mkdirSync(work, { recursive: true });
  writeFileSync(join(agent, "models.json"), JSON.stringify({ providers: { agentrun: { baseUrl: `${origin}/v1`, api: "openai-responses", apiKey: "k", models: [{ id: "fake-model", name: "Fake", reasoning: true, contextWindow: 100_000, maxTokens: 4_000, cost: { input: 1, output: 4, cacheRead: 0, cacheWrite: 0 } }] } } }));
  writeFileSync(join(agent, "settings.json"), JSON.stringify({ defaultProvider: "agentrun", defaultModel: "fake-model", quietStartup: true }));
  const extension = join(dir, "pick.mjs");
  writeFileSync(extension, PICK_EXTENSION);
  const pi = spawn(process.execPath, [PI_CLI, "--mode", "rpc", "-ne", "-e", extension, ...extensions.flatMap((one) => ["-e", one]), "--no-mcp", "--no-skills", "-np", "--no-themes", "-nc", "--offline", "--no-session"], { cwd: work, env: { PATH: process.env.PATH, HOME: dir, PI_CODING_AGENT_DIR: agent, PI_OFFLINE: "1" }, stdio: ["pipe", "pipe", "pipe"] });
  t.after(() => pi.kill("SIGKILL"));
  let piErr = "";
  pi.stderr.on("data", (chunk) => (piErr += chunk));
  // `from`: the attach (1, 2, ...) each of `commands` came on; `events`, the type of each line pi sent.
  const seen = { commands: [], from: [], events: [], attaches: 0, refusedUntil: 0, authorizations: [] };
  const clients = new Set();
  let out = "";
  pi.stdout.on("data", (chunk) => {
    out += chunk;
    let at;
    while ((at = out.indexOf("\n")) >= 0) {
      const line = out.slice(0, at);
      out = out.slice(at + 1);
      try {
        const event = JSON.parse(line);
        seen.events.push(event.type === "message_end" ? `message_end ${event.message.role} ${event.message.stopReason ?? ""}`.trim() : event.type);
      } catch {}
      for (const client of clients) client.send(line);
    }
  });
  const wss = new WebSocketServer({ noServer: true });
  const server = createServer((_req, res) => res.writeHead(404).end());
  server.on("upgrade", (req, socket, head) => {
    seen.authorizations.push(req.headers.authorization);
    if (req.url !== "/v2/runs/run-7/attach/pi" || req.headers.authorization !== `Bearer ${TOKEN}`) return socket.end("HTTP/1.1 401 Unauthorized\r\n\r\n");
    if (Date.now() < seen.refusedUntil) return socket.end("HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\n\r\n");
    wss.handleUpgrade(req, socket, head, (client) => {
      seen.attaches += 1;
      const n = seen.attaches;
      clients.add(client);
      client.on("close", () => clients.delete(client));
      client.on("message", (data) => {
        const command = JSON.parse(data.toString());
        seen.commands.push(command);
        seen.from.push(n);
        pi.stdin.write(`${JSON.stringify(command)}\n`);
      });
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    for (const client of clients) client.terminate();
    server.closeAllConnections();
    return new Promise((resolve) => server.close(resolve));
  });
  return {
    url: `ws://127.0.0.1:${server.address().port}/v2/runs/run-7/attach/pi`,
    seen,
    pi,
    piErr: () => piErr,
    drop: (ms) => {
      seen.refusedUntil = Date.now() + ms;
      for (const client of clients) client.terminate();
    },
  };
}

/** The TUI on the stand-in, on a terminal of the test's: `{ term, result, ended }` (`ended(status)` ends the run). */
function tui(t, stand, { waitUp = async () => undefined, open } = {}) {
  const term = terminal();
  let end;
  const ended = new Promise((resolve) => (end = resolve));
  // Ended at the test's end whatever happened, or it would attach again for ever.
  t.after(() => end("test-ended"));
  const result = runPiTui({ url: stand.url, token: TOKEN, runId: "run-7", terminal: term, waitUp, ended, open });
  return { term, result, ended: end };
}

const typed = async (term, keys) => {
  term.type(keys);
  await new Promise((resolve) => setTimeout(resolve, 30));
};

test("a line typed is pi's RPC command: a prompt, or while a turn runs a steer or a follow-up; ! a command of the sandbox's; this TUI's own commands", () => {
  assert.deepEqual(commandFor("fix it"), { rpc: { type: "prompt", message: "fix it" } });
  assert.deepEqual(commandFor("and this", { streaming: true }), { rpc: { type: "steer", message: "and this" } });
  assert.deepEqual(commandFor("later", { streaming: true, followUp: true }), { rpc: { type: "follow_up", message: "later" } });
  assert.deepEqual(commandFor("!ls -la"), { bash: "ls -la", excludeFromContext: false });
  assert.deepEqual(commandFor("!! env"), { bash: "env", excludeFromContext: true });
  assert.deepEqual(commandFor("/compact keep the plan"), { rpc: { type: "compact", customInstructions: "keep the plan" }, resync: true });
  assert.deepEqual(commandFor("/new"), { rpc: { type: "new_session" }, resync: true });
  assert.deepEqual(commandFor("/resume"), { rpc: { type: "prompt", message: "/resume" }, resync: true });
  assert.deepEqual(commandFor("/tree"), { rpc: { type: "prompt", message: "/tree" }, resync: true });
  assert.deepEqual(commandFor("/model gpt-x"), { local: "model", arg: "gpt-x" });
  assert.deepEqual(commandFor("/thinking"), { local: "thinking", arg: undefined });
  assert.deepEqual(commandFor("/quit"), { local: "quit" });
  assert.deepEqual(commandFor("/raise-cap 0.5"), { local: "raise-cap", arg: "0.5" });
  assert.deepEqual(commandFor("/raise-cap"), { local: "raise-cap", arg: undefined });
  assert.deepEqual(commandFor("/name the plan"), { rpc: { type: "set_session_name", name: "the plan" } });
  assert.deepEqual(commandFor("/pick"), { rpc: { type: "prompt", message: "/pick" } }, "an extension's command goes to pi as typed");
  assert.deepEqual(commandFor("/usr/bin is where"), { rpc: { type: "prompt", message: "/usr/bin is where" } }, "a path is text");
  assert.equal(commandFor("   "), undefined);
  assert.equal(commandFor("!"), undefined);
});

test("the footer's usage, as pi's own: tokens in and out, the prompt cache's reads and writes when there are any, the cost", () => {
  assert.equal(usageLine({ tokens: { input: 1200, output: 340, cacheRead: 0, cacheWrite: 0 }, cost: 0.0123 }), "in 1.2k out 340 $0.012");
  assert.equal(usageLine({ tokens: { input: 1200, output: 340, cacheRead: 45_000, cacheWrite: 2_100 }, cost: 0.5 }), "in 1.2k out 340 R45k W2.1k $0.500");
});

test("the footer stays one line at 80 columns: the folder goes first, then the session's name, then the context share; the model, usage and link state stay", () => {
  // A pane's footer after one turn on particle-1, as it wrapped at 80 columns once the cache's reads were in it.
  const parts = [{ text: "/workspace", drop: 1 }, { text: '"notes"', drop: 2 }, { text: "particle-ai/particle-1 (medium)" }, { text: "in 9.5k out 204 R3.1k $0.003" }, { text: "5% context", drop: 3 }, { text: "reconnecting" }];
  assert.equal(footerLine(parts, 120), '/workspace  "notes"  particle-ai/particle-1 (medium)  in 9.5k out 204 R3.1k $0.003  5% context  reconnecting');
  assert.equal(footerLine(parts.filter((part) => part.text !== '"notes"' && part.text !== "reconnecting"), 78), "particle-ai/particle-1 (medium)  in 9.5k out 204 R3.1k $0.003  5% context");
  assert.equal(footerLine(parts, 78), "particle-ai/particle-1 (medium)  in 9.5k out 204 R3.1k $0.003  reconnecting");
  const narrow = footerLine(parts, 30);
  assert.ok(narrow.replace(/\x1b\[[0-9;]*m/g, "").length <= 30, narrow);
  assert.ok(narrow.startsWith("particle-ai/"), narrow);
});

test("a leave reads and drops the key events still on their way before it stops the screen, as pi's own quit does: Ctrl+D's release never reaches the shell", async () => {
  const done = [];
  let drained;
  const term = { ...terminal(), drainInput: (ms) => (done.push(`drain ${ms}`), new Promise((resolve) => (drained = resolve))), stop: () => void done.push("stop") };
  const screen = new PiScreen({ terminal: term, send: async () => ({}), raw: () => undefined, quit: () => undefined, runId: "run-1" });
  screen.start();
  const stopping = screen.stop();
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual(done, ["drain 1000"], "the screen stays up while the drain still reads");
  drained();
  await stopping;
  assert.deepEqual(done, ["drain 1000", "stop"]);
});

test("the agentrun MCP server's web_fetch and web_search are drawn for a person, not as the JSON the model reads: the page's title, status and length, the start of its text, where the part is in the page, its links counted; expanded, every link", () => {
  const term = terminal();
  const screen = new PiScreen({ terminal: term, send: async () => ({}), raw: () => undefined, quit: () => undefined, runId: "run-1" });
  const drawn = (expanded = false) => {
    const component = screen.chat.children.at(-1);
    component.setExpanded(expanded);
    // eslint-disable-next-line no-control-regex
    return component.render(110).join("\n").replace(/\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(\x07|\x1b\\)/g, "");
  };
  const links = Array.from({ length: 240 }, (_, i) => `https://example.com/page-${i}`);
  // As web_fetch answers (packages/web's webFetchText): the page's JSON, then the line saying which part this is.
  const page = { ok: true, url: "https://example.com/doc", status: 200, title: "Example Doc", text: "# Example Doc\nFirst line of the page.\nSecond line.\nThird line.\nFourth line, beyond the preview.", chars: 20000, truncated: true, original_chars: 85000, next_offset: 20000, links, via: "direct" };
  const fetched = `${JSON.stringify(page)}\nCharacters 0-20000 of 85000: call web_fetch again with offset=20000 for the rest.`;
  screen.event({ type: "tool_execution_start", toolCallId: "w1", toolName: "mcp__agentrun__web_fetch", args: { url: "https://example.com/doc" } });
  screen.event({ type: "tool_execution_end", toolCallId: "w1", toolName: "mcp__agentrun__web_fetch", result: { content: [{ type: "text", text: fetched }] }, isError: false });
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
  screen.event({ type: "tool_execution_start", toolCallId: "s1", toolName: "mcp__agentrun__web_search", args: { objective: "find the docs" } });
  screen.event({ type: "tool_execution_end", toolCallId: "s1", toolName: "mcp__agentrun__web_search", result: { content: [{ type: "text", text: `${JSON.stringify({ provider: "exa", objective: "find the docs", queries: [], results: hits })}\nCite the URL of each result you rely on.` }] }, isError: false });
  const searched = drawn();
  assert.match(searched, /web_search find the docs/);
  assert.match(searched, /2 results · exa/);
  assert.match(searched, /Result A https:\/\/a\.example\/x/);
  assert.doesNotMatch(searched, /Snippet of A|\{"provider"/);
  assert.match(drawn(true), /Snippet of A\./);

  // A page refused, and an answer that is no JSON (the MCP call's own error): said as they are.
  screen.event({ type: "tool_execution_start", toolCallId: "w2", toolName: "mcp__agentrun__web_fetch", args: { url: "http://10.0.0.1/" } });
  screen.event({ type: "tool_execution_end", toolCallId: "w2", toolName: "mcp__agentrun__web_fetch", result: { content: [{ type: "text", text: JSON.stringify({ ok: false, url: "http://10.0.0.1/", refused: "a private address" }) }] }, isError: false });
  assert.match(drawn(), /a private address/);
  screen.event({ type: "tool_execution_start", toolCallId: "w3", toolName: "mcp__agentrun__web_fetch", args: { url: "https://example.com/" } });
  screen.event({ type: "tool_execution_end", toolCallId: "w3", toolName: "mcp__agentrun__web_fetch", result: { content: [{ type: "text", text: "MCP error -32001: Request timed out" }] }, isError: true });
  assert.match(drawn(), /Request timed out/);
});

test("pi's streamed message is drawn from its RPC deltas, a part missed (attached mid-message) started at the first event seen", () => {
  const message = { role: "assistant", content: [] };
  for (const event of [
    { type: "thinking_start", contentIndex: 0 },
    { type: "thinking_delta", contentIndex: 0, delta: "hm" },
    { type: "thinking_end", contentIndex: 0, content: "hmm" },
    { type: "text_delta", contentIndex: 1, delta: "Hel" },
    { type: "text_delta", contentIndex: 1, delta: "lo" },
    { type: "toolcall_start", contentIndex: 2, id: "c1", toolName: "bash" },
    { type: "toolcall_delta", contentIndex: 2, delta: '{"command":' },
    { type: "toolcall_delta", contentIndex: 2, delta: '"ls"}' },
  ]) applyAssistantEvent(message, event);
  assert.deepEqual(message.content.slice(0, 2), [{ type: "thinking", thinking: "hmm" }, { type: "text", text: "Hello" }]);
  assert.deepEqual([message.content[2].name, message.content[2].arguments], ["bash", { command: "ls" }]);
  applyAssistantEvent(message, { type: "toolcall_end", contentIndex: 2, toolCall: { type: "toolCall", id: "c1", name: "bash", arguments: { command: "ls" } } });
  assert.deepEqual(message.content[2], { type: "toolCall", id: "c1", name: "bash", arguments: { command: "ls" } });
  const late = applyAssistantEvent({ role: "assistant", content: [] }, { type: "text_delta", contentIndex: 3, delta: "tail" });
  assert.deepEqual(late.content.filter(Boolean), [{ type: "text", text: "tail" }]);
});

test("a tool call is drawn with its arguments as the model writes them: a bash call's command shows while it streams, not \"...\" until its last delta", () => {
  const message = { role: "assistant", content: [] };
  applyAssistantEvent(message, { type: "toolcall_start", contentIndex: 0, id: "c1", toolName: "bash" });
  for (const delta of ['{"com', 'mand":"sl', "eep 40; ec"]) applyAssistantEvent(message, { type: "toolcall_delta", contentIndex: 0, delta });
  assert.deepEqual(message.content[0].arguments, { command: "sleep 40; ec" }, "the arguments so far");

  const screen = new PiScreen({ terminal: terminal(), send: async () => ({}), raw: () => undefined, quit: () => undefined, runId: "run-1" });
  screen.event({ type: "message_start", message: { role: "assistant", content: [] } });
  screen.event({ type: "message_update", assistantMessageEvent: { type: "toolcall_start", contentIndex: 0, id: "c2", toolName: "bash" } });
  for (const delta of ['{"command":"sleep', ' 40; echo l']) screen.event({ type: "message_update", assistantMessageEvent: { type: "toolcall_delta", contentIndex: 0, delta } });
  // eslint-disable-next-line no-control-regex
  const drawn = screen.chat.children.map((child) => child.render(110).join("\n")).join("\n").replace(/\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(\x07|\x1b\\)/g, "");
  assert.match(drawn, /\$ sleep 40; echo l/, drawn);
});

test("a stopped bash command says how long it ran: pi's own measure from the runner, whatever the client saw", () => {
  const screen = new PiScreen({ terminal: terminal(), send: async () => ({}), raw: () => undefined, quit: () => undefined, runId: "run-1" });
  screen.event({ type: "tool_execution_start", toolCallId: "b1", toolName: "bash", args: { command: "sleep 40; echo late" } });
  screen.event({ type: "tool_execution_end", toolCallId: "b1", toolName: "bash", result: { content: [{ type: "text", text: "Command aborted" }], details: {} }, isError: true, durationMs: 3400 });
  // eslint-disable-next-line no-control-regex
  const drawn = screen.chat.children.map((child) => child.render(110).join("\n")).join("\n").replace(/\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(\x07|\x1b\\)/g, "");
  assert.match(drawn, /\$ sleep 40; echo late/);
  assert.match(drawn, /Command aborted/);
  assert.match(drawn, /Took 3\.4s/, drawn);
});

test("a dialog the session sends again at an attach, while the screen is read anew, is shown once the read is answered, not dropped with the events the messages hold", () => {
  const sent = [];
  const screen = new PiScreen({ terminal: terminal(), send: async (command) => (sent.push(command), {}), raw: () => undefined, quit: () => undefined, runId: "run-1" });
  screen.attached();
  const read = sent.find((command) => command.type === "get_messages");
  assert.ok(read, "the attach reads the session's messages");
  // What the server sends at the attach, before the messages are answered: the open dialog pi waits on, and an event.
  screen.line({ type: "extension_ui_request", id: "pick-1", method: "select", title: "Resume a session", options: ["  first", "* second"] });
  screen.line({ type: "message_start", message: { role: "assistant", content: [] } });
  assert.deepEqual(screen.dialogs.map((dialog) => dialog.id), [], "nothing drawn until the messages are answered");
  screen.line({ type: "response", id: read.id, command: "get_messages", success: true, data: { messages: [] } });
  assert.deepEqual(screen.dialogs.map((dialog) => dialog.id), ["pick-1"], "the dialog is shown after the read");
  assert.equal(screen.streaming, undefined, "an event the messages hold is still dropped");
  // A dialog held through a read that the connection lost is not shown: the next attach sends it again.
  screen.attached();
  const again = sent.filter((command) => command.type === "get_messages").at(-1);
  screen.line({ type: "extension_ui_request", id: "pick-2", method: "confirm", title: "Sure?" });
  screen.detached("reconnecting");
  screen.attached();
  const third = sent.filter((command) => command.type === "get_messages").at(-1);
  assert.notEqual(third.id, again.id);
  screen.line({ type: "response", id: third.id, command: "get_messages", success: true, data: { messages: [] } });
  assert.deepEqual(screen.dialogs.map((dialog) => dialog.id), [], "the lost read's dialog is not shown from it");
});

test("a dialog another TUI answered is closed here: shown, held through a read, or shown through a session switch's read", () => {
  const sent = [];
  const answered = [];
  const screen = new PiScreen({ terminal: terminal(), send: async (command) => (sent.push(command), {}), raw: (line) => answered.push(line), quit: () => undefined, runId: "run-1" });
  const read = () => sent.filter((command) => command.type === "get_messages").at(-1);
  screen.attached();
  screen.line({ type: "response", id: read().id, command: "get_messages", success: true, data: { messages: [] } });
  // Shown, then answered elsewhere: off the screen, the editor back, and nothing answered from here.
  screen.line({ type: "extension_ui_request", id: "pick-1", method: "select", title: "Resume a session", options: ["  first", "* second"] });
  screen.line({ type: "extension_ui_request", id: "ask-1", method: "confirm", title: "Sure?" });
  assert.deepEqual(screen.dialogs.map((dialog) => dialog.id), ["pick-1", "ask-1"]);
  screen.line({ type: DIALOG_CLOSED, id: "pick-1" });
  assert.deepEqual(screen.dialogs.map((dialog) => dialog.id), ["ask-1"], "the one closed elsewhere goes, the other stays");
  // A session switch reads the session anew and keeps what is shown: one closed during that read goes too.
  screen.line({ type: "extension_ui_request", method: "setStatus", id: "s-1", statusKey: SESSION_STATUS, statusText: "x" });
  assert.ok(screen.syncing, "the switch reads the session anew");
  screen.line({ type: DIALOG_CLOSED, id: "ask-1" });
  assert.deepEqual(screen.dialogs.map((dialog) => dialog.id), [], "closed while the switch's read is out");
  screen.line({ type: "response", id: read().id, command: "get_messages", success: true, data: { messages: [] } });
  // Held through an attach's read, then closed elsewhere before it is answered: never shown.
  screen.attached();
  screen.line({ type: "extension_ui_request", id: "pick-2", method: "select", title: "Resume a session", options: ["  first"] });
  screen.line({ type: DIALOG_CLOSED, id: "pick-2" });
  screen.line({ type: "response", id: read().id, command: "get_messages", success: true, data: { messages: [] } });
  assert.deepEqual(screen.dialogs.map((dialog) => dialog.id), [], "a held dialog closed elsewhere is not shown");
  assert.deepEqual(answered, [], "nothing is answered for a dialog closed elsewhere");
  // A line for a dialog this TUI never had changes nothing.
  screen.line({ type: DIALOG_CLOSED, id: "never" });
  assert.equal(screen.editorBox.children.at(-1), screen.editor, "the editor is in its place");
});

// The hosted server's two pauses a person ends: the workspace out of credits (pending kind balance: the run resumes by
// itself once the workspace is funded) and the run's spend cap (pending kind budget: raised with PATCH max_cost_usd).
const BALANCE = { kind: "balance", workspace_id: "ws_test", said: "The workspace is out of credits.", next_action: { type: "person", url: "https://console.example.com/billing", description: "Add credits to the workspace" } };
const BUDGET = { kind: "budget", cap_usd: 0.05, spent_usd: 0.05, suggested_cap_usd: 0.2, console_url: "https://console.example.com/runs/run-1" };
// eslint-disable-next-line no-control-regex
const plain = (lines) => lines.join("\n").replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "");
const count = (text, part) => text.split(part).length - 1;

test("the TUI on a run paused for funds says so once, with where to add them, stays attached, and says the run resumed once it goes on", () => {
  const quits = [];
  const screen = new PiScreen({ terminal: terminal(), send: async () => ({}), raw: () => undefined, quit: (why) => quits.push(why), runId: "run-1" });
  screen.runRead({ run_id: "run-1", status: "running", pending: null });
  assert.equal(plain(screen.chat.render(110)), "", "a run going on adds nothing");
  screen.runRead({ run_id: "run-1", status: "input_required", pending: BALANCE });
  screen.runRead({ run_id: "run-1", status: "input_required", pending: BALANCE });
  const chat = plain(screen.chat.render(110));
  assert.equal(count(chat, "Workspace out of credits — run paused."), 1, chat);
  assert.match(chat, /Add funds: https:\/\/console\.example\.com\/billing \(Add credits to the workspace\)/);
  assert.match(chat, /resumes automatically once the workspace is funded/);
  assert.match(plain(screen.status.render(110)), /out of credits/, "the status line says it while the pause lasts");
  screen.runRead({ run_id: "run-1", status: "running", pending: null });
  assert.match(plain(screen.chat.render(110)), /Run run-1 resumed\./);
  assert.doesNotMatch(plain(screen.status.render(110)), /out of credits/);
  assert.deepEqual(quits, [], "the TUI stays");
});

test("the TUI on a run paused at its spend cap says what it spent of which cap and how to raise it; it raises only when asked (/raise-cap), with PATCH max_cost_usd, and a 402 says where to add funds", async () => {
  const raised = [];
  let answer = { answer: { run_id: "run-1", status: "running", resumed: true } };
  const screen = new PiScreen({ terminal: terminal(), send: async () => ({}), raw: () => undefined, quit: () => undefined, runId: "run-1", raiseCap: async (usd) => (raised.push(usd), answer) });
  screen.setLink("attached");
  screen.runRead({ run_id: "run-1", status: "input_required", pending: BUDGET });
  const chat = plain(screen.chat.render(110));
  assert.match(chat, /Run run-1 is paused at its spend cap: \$0\.05 spent of its \$0\.05 cap\./, chat);
  assert.match(chat, /\/raise-cap 0\.2/);
  assert.match(chat, /agentrun runs raise-cap run-1 --max-cost-usd 0\.2/);
  assert.deepEqual(raised, [], "nothing raised unasked");
  assert.deepEqual(screen.dialogs, [], "nothing prompted unasked");

  screen.submit("/raise-cap 0.5", false);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(raised, [0.5]);
  assert.match(plain(screen.chat.render(110)), /cap raised to \$0\.50/i);

  // /raise-cap alone asks for the cap, the suggested one filled in.
  screen.submit("/raise-cap", false);
  assert.equal(screen.dialogs.length, 1, "the raise asks for the new cap");
  screen.dialogs.at(-1).component.handleInput("\r");
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(raised, [0.5, 0.2]);

  // A raise the server refuses for funds says where to add them.
  answer = { refused: { status: 402, code: "insufficient_credits", message: "The workspace has no credits left.", details: { reason: "balance_exhausted" }, next_action: { url: "https://console.example.com/billing" } } };
  screen.submit("/raise-cap 1", false);
  await new Promise((resolve) => setImmediate(resolve));
  assert.match(plain(screen.chat.render(110)), /out of credits: add funds at https:\/\/console\.example\.com\/billing/);
  screen.submit("/raise-cap lots", false);
  assert.deepEqual(raised, [0.5, 0.2, 1], "a cap that is not dollars is never sent");
});

test("the TUI keeps the cap a raise asks for current at each read, even with no new pause to say", () => {
  const screen = new PiScreen({ terminal: terminal(), send: async () => ({}), raw: () => undefined, quit: () => undefined, runId: "run-1", raiseCap: async () => ({}) });
  screen.setLink("attached");
  screen.runRead({ run_id: "run-1", status: "input_required", pending: BUDGET });
  // Raised to $0.20, the run reached that cap before the next read: still budget, a new suggestion.
  screen.runRead({ run_id: "run-1", status: "input_required", pending: { ...BUDGET, cap_usd: 0.2, spent_usd: 0.2, suggested_cap_usd: 0.8 } });
  assert.match(plain(screen.status.render(110)), /\/raise-cap 0\.8/, "the status line names the new suggestion");
  screen.submit("/raise-cap", false);
  assert.equal(screen.dialogs.length, 1);
  assert.match(plain(screen.dialogs.at(-1).component.render(110)), /0\.8/, "the prompt is filled with the new suggestion");
});

test("the TUI says the pause again after a dropped connection draws the chat anew", () => {
  const screen = new PiScreen({ terminal: terminal(), send: async () => ({}), raw: () => undefined, quit: () => undefined, runId: "run-1" });
  screen.runRead({ run_id: "run-1", status: "input_required", pending: BALANCE });
  screen.rebuild([]);
  assert.match(plain(screen.chat.render(110)), /Add funds: https:\/\/console\.example\.com\/billing/, "the funding link is back");
  screen.runRead({ run_id: "run-1", status: "running", pending: null });
  screen.rebuild([]);
  assert.doesNotMatch(plain(screen.chat.render(110)), /Add funds/, "a pause that ended is not said again");
});

test("a raise the server refuses for funds with no link of its own names the server's console; a raise that leaves the run paused says so", async () => {
  let answer = { refused: { status: 402, code: "insufficient_credits", message: "No credits.", details: { reason: "balance_exhausted" } } };
  const screen = new PiScreen({ terminal: terminal(), send: async () => ({}), raw: () => undefined, quit: () => undefined, runId: "run-1", consoleUrl: "https://console.example.com", raiseCap: async () => answer });
  screen.setLink("attached");
  screen.submit("/raise-cap 1", false);
  await new Promise((resolve) => setImmediate(resolve));
  assert.match(plain(screen.chat.render(110)), /add funds in the console at https:\/\/console\.example\.com/);

  answer = { answer: { run_id: "run-1", max_cost_usd: 2, resumed: false, status: "input_required", state: "waiting" } };
  screen.submit("/raise-cap 2", false);
  await new Promise((resolve) => setImmediate(resolve));
  const chat = plain(screen.chat.render(110));
  assert.match(chat, /Cap raised to \$2\.00, but the run is still paused at it/);
  assert.doesNotMatch(chat, /\$2\.00; the run goes on/);

  answer = { answer: { run_id: "run-1", max_cost_usd: 3, resumed: true, status: "running" } };
  screen.submit("/raise-cap 3", false);
  await new Promise((resolve) => setImmediate(resolve));
  assert.match(plain(screen.chat.render(110)), /Cap raised to \$3\.00; the run goes on\./);
});

test("a raise of a working run's cap says the server's note, never that the run is paused", async () => {
  const note = "The $2.00 cap holds from the run's next step; a step already under way keeps the $1.00 cap it was admitted at.";
  let answer = { answer: { run_id: "run-1", max_cost_usd: 2, resumed: false, note } };
  const screen = new PiScreen({ terminal: terminal(), send: async () => ({}), raw: () => undefined, quit: () => undefined, runId: "run-1", raiseCap: async () => answer });
  screen.setLink("attached");
  screen.runRead({ run_id: "run-1", status: "running", pending: null });
  screen.submit("/raise-cap 2", false);
  await new Promise((resolve) => setImmediate(resolve));
  let chat = plain(screen.chat.render(110));
  assert.match(chat, /Cap raised to \$2\.00\. The \$2\.00 cap holds from the run's next step/);
  assert.doesNotMatch(chat, /still paused/);

  // Hosted answers a working run's raise with its status and no note.
  answer = { answer: { run_id: "run-1", max_cost_usd: 3, resumed: false, status: "running", state: "working" } };
  screen.submit("/raise-cap 3", false);
  await new Promise((resolve) => setImmediate(resolve));
  chat = plain(screen.chat.render(110));
  assert.match(chat, /Cap raised to \$3\.00\./);
  assert.doesNotMatch(chat, /still paused/);
});

test("a read of the run that changes nothing leaves the status line's own notice (a compaction, a retry) alone", () => {
  const screen = new PiScreen({ terminal: terminal(), send: async () => ({}), raw: () => undefined, quit: () => undefined, runId: "run-1" });
  screen.line({ type: "compaction_start" });
  screen.runRead({ run_id: "run-1", status: "running", pending: null });
  assert.match(plain(screen.status.render(110)), /Compacting/, "a running read keeps the compaction notice");
});

test("agentrun pi: the TUI on a pi session over the attach route; a turn, a tool call, a person's command, a dialog, Esc; a dropped connection attached again; leaving leaves the session to the next TUI, drawn whole", { timeout: 120_000 }, async (t) => {
  t.gw = await gateway(t);
  const { dir } = scratch("pi-tui");
  const stand = await pane(t, dir);
  let waits = 0;
  const first = tui(t, stand, { waitUp: async () => void (waits += 1) });
  const { term } = first;
  const say = () => `${term.text().slice(-3000)}\n--- pi's stderr: ${stand.piErr().slice(-2000)}`;
  await until(() => stand.seen.commands.some((c) => c.type === "get_messages"), "the attach's resync");
  assert.deepEqual(stand.seen.authorizations, [`Bearer ${TOKEN}`], "the token as the handshake's bearer");
  await until(() => term.text().includes("fake-model"), `the footer names the session's model: ${say()}`);

  // A turn: what is typed goes as pi's prompt; the streamed answer is drawn.
  await typed(term, "hello there");
  await typed(term, "\r");
  await until(() => term.text().includes("Answer 1."), `the answer drawn: ${say()}`);
  assert.ok(stand.seen.commands.some((c) => c.type === "prompt" && c.message === "hello there"));

  // A tool call, drawn with pi's bash renderer, its output in it.
  await typed(term, "RUN:echo tui-$((6*7))");
  await typed(term, "\r");
  await until(() => term.text().includes("tui-42"), `the tool's output drawn: ${say()}`);
  await until(() => term.text().includes("Answer 3."), `the turn's end: ${say()}`);

  // A person's command (!): pi's RPC bash, its output streamed into pi's bash component.
  await typed(term, "!echo by-hand-$((3*3))");
  await typed(term, "\r");
  await until(() => term.text().includes("by-hand-9"), `the command's output: ${say()}`);
  assert.ok(stand.seen.commands.some((c) => c.type === "bash" && c.command === "echo by-hand-$((3*3))" && c.excludeFromContext === false));

  // An extension's dialog: drawn, answered, and its answer is pi's.
  await typed(term, "/pick");
  await typed(term, "\r");
  await until(() => term.text().includes("Pick one"), `the dialog drawn: ${say()}`);
  await typed(term, "\x1b[B");
  await typed(term, "\r");
  await until(() => term.text().includes("picked blue"), `the pick's answer reached pi: ${say()}`);

  // Esc stops a turn in flight: "Working." drawn after the prompt, as the earlier turns' is in what was written before.
  const before = term.text().length;
  await typed(term, "SLOW please");
  await typed(term, "\r");
  await until(() => term.text().slice(before).includes("Working."), `the turn shows as running: ${say()}`);
  await typed(term, "\x1b");
  await until(() => stand.seen.commands.some((c) => c.type === "abort"), "Esc sends abort");
  await until(() => term.text().includes("Operation aborted"), `the turn drawn as aborted: ${say()}`);

  // The connection drops: the TUI waits for the session again and attaches by itself; meanwhile what is typed stays.
  const attaches = stand.seen.attaches;
  const resyncs = stand.seen.commands.filter((c) => c.type === "get_messages").length;
  stand.drop(1_500);
  await until(() => term.text().includes("reconnecting"), `the footer says the session is away: ${say()}`);
  await typed(term, "kept for later");
  await typed(term, "\r");
  await until(() => term.text().includes("Not attached"), `sending while away is held: ${say()}`);
  await until(() => stand.seen.attaches > attaches, "attached again", 20_000);
  await until(() => stand.seen.commands.filter((c) => c.type === "get_messages").length > resyncs, "drawn anew at the attach");
  assert.ok(waits >= 2, `it waited for the session before each attach (${waits})`);
  assert.ok(!stand.seen.commands.some((c) => c.message === "kept for later"), "nothing typed while away was sent");
  await typed(term, "\r");
  await until(() => stand.seen.commands.some((c) => c.type === "prompt" && c.message === "kept for later"), `the kept text sent once back: ${say()}`);

  // Ctrl+D on an empty editor leaves; the session goes on.
  await typed(term, "\x04");
  assert.deepEqual(await first.result, { left: "quit" });
  assert.equal(stand.pi.exitCode, null, "pi still runs: leaving never ends the session");

  // The next TUI draws the session whole: every earlier turn, the tool's output, the person's command.
  const second = tui(t, stand);
  await until(() => ["hello there", "Answer 1.", "tui-42", "by-hand-9", "kept for later"].every((text) => second.term.text().includes(text)), `the session drawn whole: ${second.term.text().slice(-4000)}`);
  second.ended("cancelled");
  assert.deepEqual(await second.result, { ended: "cancelled" }, "the run's end ends the TUI");

  // A run that ends while the TUI waits for its session: the wait is called off, so the CLI exits then, not at its bound.
  let waitingOn;
  const third = tui(t, stand, { waitUp: (_say, signal) => new Promise((resolve) => ((waitingOn = signal), signal?.addEventListener("abort", resolve))) });
  await until(() => waitingOn !== undefined || third.term.text().includes("pi on AgentRun"), "the third TUI waits for the session");
  third.ended("cancelled");
  assert.deepEqual(await third.result, { ended: "cancelled" });
  assert.equal(waitingOn?.aborted, true, "the wait for the session is called off at the run's end");
});

test("Esc on a running command says the abort once: the command's own (Command aborted), not pi's again for the request it ends at once after; drawn so again by the next TUI", { timeout: 120_000 }, async (t) => {
  t.gw = await gateway(t);
  const { dir } = scratch("pi-abort");
  const stand = await pane(t, dir);
  const { term } = tui(t, stand);
  const say = () => `${term.text().slice(-3000)}\n--- pi's stderr: ${stand.piErr().slice(-2000)}`;
  await until(() => term.text().includes("fake-model"), `the footer drawn: ${say()}`);
  await typed(term, "RUN:echo started-$((2*3)) && sleep 30");
  await typed(term, "\r");
  await until(() => term.text().includes("started-6"), `the command runs: ${say()}`);
  await typed(term, "\x1b");
  await until(() => term.text().includes("Command aborted"), `the command drawn as aborted: ${say()}`);
  await until(() => stand.seen.events.includes("agent_end"), `the turn's end: ${stand.seen.events.join(", ")}`);
  // Another turn, so every event of the aborted one is drawn before it.
  await typed(term, "after the abort");
  await typed(term, "\r");
  await until(() => /Answer \d+\./.test(term.text()), `the next turn's answer: ${say()}\n--- events: ${stand.seen.events.join(", ")}`);
  assert.doesNotMatch(term.text(), /Operation aborted/, say());
  const next = tui(t, stand);
  await until(() => next.term.text().includes("after the abort") && /Answer \d+\./.test(next.term.text()), `the session drawn whole: ${next.term.text().slice(-3000)}`);
  assert.match(next.term.text(), /Command aborted/);
  assert.doesNotMatch(next.term.text(), /Operation aborted/);
});

test("the wait for a pane's session that finds the run ended hands the end over when asked (the TUI ends with it), and fails otherwise", { timeout: 30_000 }, async (t) => {
  const { env } = scratch("pi-ended");
  // A run that ended: its read says so, and its attach route has no session.
  const server = createServer((req, res) => {
    if (req.headers.authorization !== `Bearer ${TOKEN}`) return res.writeHead(401).end();
    if (req.method === "GET" && req.url === "/v2/runs/run-7") return res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ run_id: "run-7", status: "cancelled" }));
    // A run that failed: its read carries why.
    if (req.method === "GET" && req.url === "/v2/runs/run-8") return res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ run_id: "run-8", status: "failed", error: { code: "run_failed", message: "the sandbox could not be made", retryable: false } }));
    res.writeHead(404).end();
  });
  server.on("upgrade", (_req, socket) => socket.end("HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\n\r\n"));
  server.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}/v2`;
  const said = [];
  const io = { stdout: { write: () => true }, stderr: { write: (text) => (said.push(String(text)), true) } };
  const wait = (ended, runId = "run-7") => ({
    command: ["wait"], pathParams: [], help: [], options: {}, summary: "", route: "",
    run: async ({ values, env: given, io: out, cli: c }) => {
      const target = c.targetOf(values, given);
      await paneUp({ cli: c, target, io: out, runId, path: `/v2/runs/${runId}/attach/pi`, name: "pi", label: "pi session", patient: true, ...(ended ? { ended } : {}) });
      return 0;
    },
  });
  let end;
  assert.equal(await runLocal(wait((status) => (end = status)), ["wait", "--base-url", base], { ...env, AGENTRUN_API_KEY: TOKEN }, io), 0, said.join(""));
  assert.equal(end, "cancelled", "the end handed over");
  assert.equal(await runLocal(wait(), ["wait", "--base-url", base], { ...env, AGENTRUN_API_KEY: TOKEN }, io), 1);
  assert.match(said.join(""), /Run run-7 ended \(cancelled\) before its pi session came up\./);
  // A failed run's words come with it: why it failed, not only that it did.
  assert.equal(await runLocal(wait(undefined, "run-8"), ["wait", "--base-url", base], { ...env, AGENTRUN_API_KEY: TOKEN }, io), 1);
  assert.match(said.join(""), /Run run-8 ended \(failed\) before its pi session came up: the sandbox could not be made/);
});

test("agentrun pi refuses before any request: both --agent and --run, a bad id, an argument but resume, no terminal", { timeout: 60_000 }, async () => {
  const { env } = scratch("pi-flags");
  for (const args of [["--agent", "a", "--run", "b"], ["--run", "bad id"], ["--agent", "pi", "--effort", "xhigh"], ["--run", "run-7"], ["resume", "--last"], ["continue"], ["resume", "again"]]) {
    const out = await cli({ ...env, AGENTRUN_API_KEY: TOKEN }, ["pi", ...args, "--base-url", "http://127.0.0.1:9/v2"]);
    assert.equal(out.code, 2, `${args.join(" ")}: ${out.err}`);
  }
  const plain = await cli({ ...env, AGENTRUN_API_KEY: TOKEN }, ["pi", "--run", "run-7", "--base-url", "http://127.0.0.1:9/v2"]);
  assert.match(plain.err, /run it in a terminal/);
  const effort = await cli({ ...env, AGENTRUN_API_KEY: TOKEN }, ["pi", "--agent", "pi", "--effort", "xhigh", "--base-url", "http://127.0.0.1:9/v2"]);
  assert.match(effort.err, /--effort xhigh: low, medium or high/, "a flag is checked before the terminal is");
});

test("the TUI's first attach opens what the command asked: a new session before the screen is drawn, pi's pick of an earlier one, or the session as it is; an attach again opens nothing", { timeout: 120_000 }, async (t) => {
  t.gw = await gateway(t);
  const { dir } = scratch("pi-open");
  const stand = await pane(t, dir);
  const kinds = () => stand.seen.commands.map((c) => (c.type === "prompt" ? `prompt ${c.message}` : c.type));

  // A turn first, so the session has something a new one leaves behind.
  const first = tui(t, stand);
  await until(() => first.term.text().includes("fake-model"), "the first TUI drawn");
  assert.ok(!kinds().includes("new_session"), "no open: the session as it is");
  await typed(first.term, "before the new one");
  await typed(first.term, "\r");
  await until(() => first.term.text().includes("Answer 1."), "the first turn's answer");
  await typed(first.term, "\x04");
  await first.result;

  // "new": new_session, answered, before the screen's state and messages are read; the old turn is not drawn.
  const from = stand.seen.commands.length;
  const fresh = tui(t, stand, { open: "new" });
  await until(() => stand.seen.commands.slice(from).some((c) => c.type === "get_messages"), "the new TUI's resync");
  const opened = kinds().slice(from);
  assert.equal(opened[0], "new_session", `a new session first: ${opened.join(", ")}`);
  assert.ok(opened.indexOf("get_messages") > 0);
  await until(() => fresh.term.text().includes("fake-model"), "the new TUI drawn");
  assert.ok(!fresh.term.text().includes("before the new one"), "the new session holds none of the old one's turns");
  // Attached again after a drop: the session as it is, no second new one.
  const attaches = stand.seen.attaches;
  stand.drop(500);
  await until(() => stand.seen.attaches > attaches, "attached again", 20_000);
  await until(() => kinds().slice(from).filter((k) => k === "get_messages").length >= 2, "drawn anew");
  assert.equal(kinds().slice(from).filter((k) => k === "new_session").length, 1, "one new session, at the first attach alone");
  await typed(fresh.term, "\x04");
  await fresh.result;

  // "resume": the session drawn, then pi's /resume asked (the pane's extension answers it with its pick).
  const at = stand.seen.commands.length;
  const resumed = tui(t, stand, { open: "resume" });
  await until(() => kinds().slice(at).includes("prompt /resume"), "the resume asked");
  const order = kinds().slice(at);
  assert.ok(order.indexOf("get_messages") < order.indexOf("prompt /resume"), `drawn, then the pick: ${order.join(", ")}`);
  assert.ok(!order.includes("new_session"));
  resumed.ended("cancelled");
  await resumed.result;
});

test("a session switch on a pane, made by any TUI attached (/new here), is drawn on every TUI: each reads the session anew, and the next prompt from the one that did not switch goes to the session it shows", { timeout: 120_000 }, async (t) => {
  t.gw = await gateway(t);
  const { dir } = scratch("pi-switch");
  const stand = await pane(t, dir, { extensions: [PANE_EXTENSION] });
  const from = (n, at = 0) => stand.seen.commands.slice(at).filter((_c, i) => stand.seen.from[at + i] === n).map((c) => c.type);

  const a = tui(t, stand);
  await until(() => a.term.text().includes("fake-model"), "the first TUI drawn");
  await typed(a.term, "before the switch");
  await typed(a.term, "\r");
  await until(() => a.term.text().includes("Answer 1."), "the first turn's answer");
  const b = tui(t, stand);
  await until(() => stand.seen.attaches === 2 && from(2).includes("get_messages"), "the second TUI drawn");

  const at = stand.seen.commands.length;
  await typed(b.term, "/new");
  await typed(b.term, "\r");
  await until(() => from(2, at).includes("new_session"), "the second TUI's /new");
  await until(() => from(1, at).includes("get_messages"), "the first TUI, which did not switch, draws the session anew");
  assert.ok(!from(1, at).includes("new_session"), "the first TUI made no switch of its own");
  // Its next prompt goes to the session both now show, which holds none of the old one's turns.
  const asked = t.gw.bodies.length;
  await typed(a.term, "after the switch");
  await typed(a.term, "\r");
  await until(() => t.gw.bodies.length > asked, "the first TUI's prompt asked of the model");
  assert.match(t.gw.bodies[asked], /after the switch/);
  assert.doesNotMatch(t.gw.bodies[asked], /before the switch/, "asked in the new session");
  await typed(a.term, "\x04");
  await typed(b.term, "\x04");
  await Promise.all([a.result, b.result]);
});

const projectServer = (t, opts) => projectServerOf(t, TOKEN, opts);
const piPaneOf = (base, argv, env, gitDir) => paneOf(piPane, TOKEN, base, argv, env, gitDir);

test("agentrun pi imports its TUI (seconds, cold) while the pane starts, not after: the import is under way before the run's start is asked for", { timeout: 30_000 }, async (t) => {
  const { env } = scratch("pi-load");
  const server = await projectServer(t);
  const io = { stdin: { isTTY: true }, stdout: { isTTY: true, write: () => true }, stderr: { write: () => true } };
  let requestsAtLoad;
  const loadTui = () => ((requestsAtLoad = [...server.seen.requests]), new Promise(() => undefined));
  // The stand-in has no attach route: the wait for the session fails, after the start, while the import never ends.
  await runLocal({ ...PI, loadTui }, ["pi", "--agent", "pi", "--base-url", server.base], { ...env, AGENTRUN_API_KEY: TOKEN, GIT_DIR: "/nonexistent-git-dir" }, io).catch(() => undefined);
  assert.deepEqual(requestsAtLoad, [], "the import started before any request");
  assert.deepEqual(server.seen.requests.slice(0, 1), ["POST /v2/agents/pi/runs"], "and the start was asked for meanwhile");
});


test("agentrun pi hands its TUI each read of the run (a pause among them) and a raise that is PATCH max_cost_usd, sent only when the TUI asks", { timeout: 30_000 }, async (t) => {
  mock.timers.enable({ apis: ["setInterval"] });
  t.after(() => mock.timers.reset());
  const { env } = scratch("pi-run-reads");
  const silent = await silentServer(t, { cap: 2, run: { status: "input_required", pending: BALANCE } });
  const base = silent.url.replace(/^ws/, "http").replace(/\/runs\/.*$/, "");
  const io = { stdin: { isTTY: true }, stdout: { isTTY: true, write: () => true }, stderr: { write: () => true } };
  let seen;
  const loadTui = async () => ({
    runPiTui: async ({ watchRun, raiseCap, consoleUrl }) => {
      const runs = [];
      watchRun((run) => runs.push(run));
      assert.deepEqual(silent.patches, [], "no raise before one is asked for");
      mock.timers.tick(5_000);
      await until(() => runs.length, "a read of the run");
      const raised = await raiseCap(0.75);
      seen = { runs, raised, consoleUrl };
      return { left: "quit" };
    },
  });
  const code = await runLocal({ ...PI, loadTui }, ["pi", "--run", "run-7", "--base-url", base], { ...env, AGENTRUN_API_KEY: TOKEN, GIT_DIR: "/nonexistent-git-dir" }, io);
  assert.equal(code, 0);
  assert.equal(seen.runs[0].pending.kind, "balance");
  assert.deepEqual(silent.patches, [{ path: "/v2/runs/run-7", body: { max_cost_usd: 0.75 } }]);
  assert.equal(seen.raised.answer?.run_id, "run-7");
  assert.match(seen.consoleUrl ?? "", /^https?:\/\//, "the TUI is told the server's console, for a refused raise's funding line");
});

test("agentrun pi on a workspace out of credits (402 insufficient_credits) says where to add funds, not the code alone", { timeout: 30_000 }, async (t) => {
  const { env } = scratch("pi-402");
  const server = await projectServer(t, { refuse: { status: 402, code: "insufficient_credits", message: "The workspace has no credits left.", details: { reason: "balance_exhausted" }, next_action: { type: "person", url: "https://console.example.com/billing", description: "Add credits" } } });
  const refused = await piPaneOf(server.base, ["--agent", "pi"], env).catch((error) => ({ error }));
  const words = String(refused.said ?? "") + String(refused.error?.message ?? "");
  assert.match(words, /insufficient_credits: The workspace has no credits left/);
  assert.match(words, /add funds at https:\/\/console\.example\.com\/billing/);
  assert.ok(server.seen.runs.every((run) => !("max_cost_usd" in run.body)), "no cap sent unasked");
});

test("agentrun pi: a --max-cost-usd not applied is said again once the TUI is gone (a TUI clears the screen it draws on), last before the leave's words", { timeout: 30_000 }, async (t) => {
  const { env } = scratch("pi-cap-after");
  const silent = await silentServer(t, { cap: 2 });
  const base = silent.url.replace(/^ws/, "http").replace(/\/runs\/.*$/, "");
  const said = [];
  // One terminal: what the CLI says and what the TUI draws, which starts by clearing the screen.
  const io = { stdin: { isTTY: true }, stdout: { isTTY: true, write: (text) => (said.push(String(text)), true) }, stderr: { write: (text) => (said.push(String(text)), true) } };
  const CLEAR = "\x1b[2J\x1b[H";
  const loadTui = async () => ({ runPiTui: async () => (said.push(`${CLEAR}[pi's screen]`), {}) });
  const code = await runLocal({ ...PI, loadTui }, ["pi", "--run", "run-7", "--max-cost-usd", "5", "--base-url", base], { ...env, AGENTRUN_API_KEY: TOKEN, GIT_DIR: "/nonexistent-git-dir" }, io);
  const out = said.join("");
  assert.equal(code, 0, out);
  const line = "agentrun pi: --max-cost-usd 5 is not applied: run run-7 keeps its cap of $2.00. To raise it: agentrun runs raise-cap run-7 --max-cost-usd 5\n";
  assert.ok(out.startsWith(line), `said before the TUI: ${JSON.stringify(out)}`);
  const shown = out.slice(out.lastIndexOf(CLEAR));
  assert.ok(shown.includes(`${line}agentrun pi: run run-7's session goes on.`), `said again after the TUI cleared the screen: ${JSON.stringify(out)}`);
});

test("agentrun pi's pane: in a GitHub checkout the repo's one agent (whichever CLI made it), else one made for pi; a live pane joined; a new session, resume's pick, or with --run the session as left", { timeout: 60_000 }, async (t) => {
  const { dir, env } = scratch("pi-pane-of");
  delete env.AGENTRUN_PI_AGENT;
  const git = checkout(dir, "git@github.com:acme/widget.git");

  // The agent agentrun codex made for the repo is pi's too.
  const bound = await projectServer(t, { agents: [{ agent_id: "widget", definition: { id: "widget", harness: "codex", repo: "acme/widget" } }] });
  const one = await piPaneOf(bound.base, [], env, git);
  assert.equal(one.code, 0, one.said);
  assert.deepEqual(one.pane, { runId: "run-7", agent: "widget", open: "new" });
  assert.deepEqual(bound.seen.requests, ["GET /v2/agents?limit=100", "POST /v2/agents/widget/runs"]);
  assert.deepEqual(bound.seen.runs, [{ agent: "widget", body: { input: { content: "pi · acme/widget" }, pane: "pi" } }]);
  assert.match(one.said, /agentrun pi: agent widget, bound to acme\/widget\n/);
  assert.match(one.said, /agentrun pi: run run-7\n/);

  // None bound: one made for pi, on the default pi agent's sandbox and model.
  const bare = await projectServer(t, { agents: [{ agent_id: "pi", definition: { id: "pi", model: "openai/gpt-6.1-sol", computer: { kind: "sandbox", provider: "archil" } } }] });
  const made = await piPaneOf(bare.base, ["--effort", "high"], env, git);
  assert.equal(made.code, 0, made.said);
  assert.deepEqual(bare.seen.agents, [{ definition: { id: "widget", name: "acme/widget", instructions: "You work on the GitHub repository acme/widget, checked out in /workspace.", harness: "pi", computer: { kind: "sandbox", provider: "archil" }, model: "openai/gpt-6.1-sol", repo: "acme/widget" } }]);
  assert.deepEqual(bare.seen.runs, [{ agent: "widget", body: { input: { content: "pi · acme/widget" }, pane: "pi", effort: "high" } }]);
  assert.match(made.said, /agentrun pi: made agent widget for acme\/widget\n/);

  // The agent's pane live: joined in the session it is in (a new one would fork it from the TUIs already attached), or
  // resume's pick.
  const live = await projectServer(t, { agents: [{ agent_id: "widget", definition: { id: "widget", repo: "acme/widget" } }], existing: true });
  const joined = await piPaneOf(live.base, [], env, git);
  assert.equal(joined.code, 0, joined.said);
  assert.deepEqual(joined.pane, { runId: "run-7", agent: "widget", open: undefined }, "no new session for a join");
  assert.match(joined.said, /agentrun pi: joining run run-7, the agent's live pi\n/);
  assert.deepEqual((await piPaneOf(live.base, ["resume"], env, git)).pane, { runId: "run-7", agent: "widget", open: "resume" });

  // --run: no request; the session as it was left, or resume's pick.
  const quiet = await projectServer(t);
  assert.deepEqual((await piPaneOf(quiet.base, ["--run", "run-9"], env, git)).pane, { runId: "run-9", open: undefined });
  assert.deepEqual((await piPaneOf(quiet.base, ["--run", "run-9", "resume"], env, git)).pane, { runId: "run-9", open: "resume" });
  assert.deepEqual(quiet.seen.requests, []);

  // Outside a GitHub checkout: AGENTRUN_PI_AGENT, else the agent pi.
  const plain = await projectServer(t);
  assert.equal((await piPaneOf(plain.base, [], env)).code, 0);
  assert.equal((await piPaneOf(plain.base, [], { ...env, AGENTRUN_PI_AGENT: "mine" })).code, 0);
  assert.deepEqual(plain.seen.runs.map((run) => run.agent), ["pi", "mine"]);
  assert.deepEqual(plain.seen.requests.filter((r) => r.startsWith("GET")), [], "no agent list read outside a checkout");
});

test("agentrun pi outside a GitHub checkout, on a server with no agent pi: says the next step (a GitHub checkout, or --agent), not the 404 alone", { timeout: 30_000 }, async (t) => {
  const { env } = scratch("pi-no-agent");
  delete env.AGENTRUN_PI_AGENT;
  const server = await projectServer(t, { missing: ["pi", "named"] });
  const none = await piPaneOf(server.base, [], env).catch((error) => ({ error }));
  assert.match(String(none.said ?? "") + String(none.error?.message ?? ""), /no agent pi\. Run agentrun pi in a checkout whose origin is on GitHub \(its agent is made for you\), or name an agent with --agent AGENT_ID \(or AGENTRUN_PI_AGENT\)\./);
  // An agent the person named: the server's words alone, as before.
  const named = await piPaneOf(server.base, ["--agent", "named"], env).catch((error) => ({ error }));
  const words = String(named.said ?? "") + String(named.error?.message ?? "");
  assert.match(words, /not_found: no agent named/);
  assert.doesNotMatch(words, /GitHub/);
});

test("agentrun pi: a leave while the session's WebSocket is still opening closes it, so nothing attaches after and no open handle is left", { timeout: 30_000 }, async (t) => {
  // A server that takes the upgrade's request and holds it unanswered: the TUI's WebSocket stays opening.
  const held = [];
  const server = createServer((_req, res) => res.writeHead(426).end());
  server.on("upgrade", (_req, socket) => void held.push(socket));
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    for (const socket of held) socket.destroy();
    server.close();
  });
  // The TUI's own socket among the handles that keep this process alive, found by its ports (the server's side of it is
  // the held socket). An opening WebSocket nobody closes holds the process on it; Node's WebSocket lets it go once it is
  // closed (its server never told).
  const port = server.address().port;
  const tuiSocket = () => process._getActiveHandles().find((handle) => handle.remotePort === port && handle.localPort === held[0]?.remotePort);
  const { term, result, ended } = tui(t, { url: `ws://127.0.0.1:${port}/v2/runs/run-7/attach/pi` });
  await until(() => held.length === 1, "the TUI's WebSocket, opening");
  assert.ok(tuiSocket(), "the TUI's socket, open while its WebSocket opens");
  // The run ends while it opens: the TUI leaves, and the opening WebSocket is closed, not left to open with nobody on it.
  ended("cancelled");
  assert.deepEqual(await result, { ended: "cancelled" });
  await until(() => !tuiSocket(), "the TUI's socket let go", 5_000);
  assert.equal(held.length, 1, "no second WebSocket was opened after the leave");
  assert.doesNotMatch(term.text(), /attached/i, "nothing attached");
});

/** A process of its own running pi's TUI on `url` (with a terminal of its own), leaving once attached; then, with `bound`,
 *  handing its code to leaveWith as `agentrun pi` does. It prints "left" once the TUI is gone. */
const LEAVER = `
import { runPiTui } from ${JSON.stringify(new URL("../lib/pi-tui.mjs", import.meta.url).href)};
import { leaveWith } from ${JSON.stringify(new URL("../lib/pane.mjs", import.meta.url).href)};
const [url, bound] = process.argv.slice(1);
const terminal = { start: () => undefined, stop: () => undefined, drainInput: async () => undefined, write: () => undefined, columns: 110, rows: 60, kittyProtocolActive: false, moveBy() {}, hideCursor() {}, showCursor() {}, clearLine() {}, clearFromCursor() {}, clearScreen() {}, setTitle() {}, setProgress() {}, setProgramStatus() {} };
let end;
const ended = new Promise((resolve) => (end = resolve));
setTimeout(() => end("cancelled"), 1_000);
const result = await runPiTui({ url, token: "t", runId: "run-7", terminal, waitUp: async () => undefined, ended });
process.stdout.write("left " + JSON.stringify(result) + "\\n");
if (bound === "bound") leaveWith(process, 0);
`;

test("agentrun pi exits once its TUI is gone, even when the server never answers the WebSocket's close", { timeout: 60_000 }, async (t) => {
  // Node's own WebSocket waits for the server's answer to a close with no bound, its socket holding the process open: on a
  // deployed server `agentrun pi` said how to attach again and then did not exit for 20 s and more.
  const silent = await silentServer(t);
  const leaver = (bound) => {
    const child = spawn(process.execPath, ["--input-type=module", "-e", LEAVER, silent.url, bound], { stdio: ["ignore", "pipe", "pipe"] });
    t.after(() => child.exitCode === null && child.kill("SIGKILL"));
    let out = "";
    child.stdout.on("data", (chunk) => (out += chunk));
    child.stderr.on("data", (chunk) => (out += chunk));
    const exited = new Promise((resolve) => child.once("exit", (code) => resolve(code)));
    return { child, exited, out: () => out };
  };
  const within = (promise, ms) => Promise.race([promise, new Promise((resolve) => setTimeout(() => resolve("still running"), ms))]);

  const held = leaver("none");
  await until(() => /^left /m.test(held.out()), `the unbounded TUI left: ${held.out()}`);
  assert.match(held.out(), /left \{"ended":"cancelled"\}/);
  assert.equal(await within(held.exited, 3_000), "still running", "without the bound, the unanswered close holds the process");

  const bounded = leaver("bound");
  await until(() => /^left /m.test(bounded.out()), `the bounded TUI left: ${bounded.out()}`);
  assert.equal(await within(bounded.exited, 5_000), 0, `the process exits with the command's code: ${bounded.out()}`);
  assert.equal(silent.held.length, 2, "one WebSocket each, none opened again after its leave");
});

test("agentrun pi: --max-cost-usd on a run already started (--run, or the live pane joined) is said not applied, with the run's cap and how to raise it", { timeout: 60_000 }, async (t) => {
  const { env } = scratch("pi-cap-kept");
  delete env.AGENTRUN_PI_AGENT;
  const again = await projectServer(t, { run: { cap: 2 } });
  const back = await piPaneOf(again.base, ["--run", "run-9", "--max-cost-usd", "5"], env);
  assert.equal(back.code, 0, back.said);
  assert.equal(back.pane.runId, "run-9");
  assert.equal(back.said, "agentrun pi: --max-cost-usd 5 is not applied: run run-9 keeps its cap of $2.00. To raise it: agentrun runs raise-cap run-9 --max-cost-usd 5\n");
  assert.deepEqual(again.seen.requests, ["GET /v2/runs/run-9"]);

  const live = await projectServer(t, { existing: true, run: { cap: 2 } });
  const joined = await piPaneOf(live.base, ["--max-cost-usd", "1"], env);
  assert.equal(joined.code, 0, joined.said);
  assert.equal(joined.said, "agentrun pi: joining run run-7, the agent's live pi\nagentrun pi: --max-cost-usd 1 is not applied: run run-7 keeps its cap of $2.00; a run's cap is raised, never lowered.\n");
});
