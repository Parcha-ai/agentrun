// `agentrun pi`: one regular run on the pi harness, on a sandbox, and pi's TUI (lib/pi-tui.mjs, the real one) drawn on a
// terminal of the test's, attached to the run's socket on this CLI's token. Against a stand-in server: the agent's read
// and make, the run's create, read and cancel, and the attach route's WebSocket speaking the attach frames.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { readdirSync, readFileSync } from "node:fs";
import { createServer } from "node:http";
import { constants as osConstants } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { setTimeout as sleep } from "node:timers/promises";
import { test } from "node:test";
import xterm from "@xterm/headless";
import { runLocal } from "../lib/cli.mjs";
import { CLI_USER_AGENT } from "../lib/own.mjs";
import { keepLastRun } from "../lib/pane.mjs";
import { PI, PI_MODEL } from "../lib/pi.mjs";
import { checkout, terminalEnds } from "./pane-support.mjs";
import { scratch } from "./support.mjs";

const TOKEN = "pi-cli-test-token-0123456789";
const until = async (check, what, ms = 20_000) => {
  for (const end = Date.now() + ms; !(await check()); await sleep(25)) if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
};

/** A terminal of the test's, drawn by a terminal emulator: `screen()` the text it shows, `type(keys)` keys typed. */
function terminal() {
  const vt = new xterm.Terminal({ cols: 100, rows: 40, allowProposedApi: true });
  let input;
  const nothing = () => undefined;
  return {
    start: (onInput) => void (input = onInput),
    stop: nothing,
    drainInput: async () => undefined,
    write: (data) => vt.write(data),
    columns: 100,
    rows: 40,
    kittyProtocolActive: false,
    ...Object.fromEntries(["moveBy", "hideCursor", "showCursor", "clearLine", "clearFromCursor", "clearScreen", "setTitle", "setProgress", "setProgramStatus"].map((name) => [name, nothing])),
    type: (keys) => input?.(keys),
    async screen() {
      await new Promise((resolve) => vt.write("", resolve));
      const buffer = vt.buffer.active;
      return Array.from({ length: buffer.length }, (_, i) => buffer.getLine(i)?.translateToString(true) ?? "").join("\n");
    },
  };
}

/** A server's WebSocket frame, unmasked. */
const frame = (op, payload) => {
  const body = Buffer.from(payload);
  const head = body.length < 126 ? [0x80 | op, body.length] : [0x80 | op, 126, body.length >> 8, body.length & 0xff];
  return Buffer.concat([Buffer.from(head), body]);
};
const HISTORY = { history: [{ role: "user", content: "hello from the history", timestamp: 1 }], open: false, model: PI_MODEL };

/** The server. Agents by id (`agents`, each a definition; one POSTed is kept); `hosted` answers capabilities as AgentRun
 *  cloud's; the run run-7, read `status` and `pending`. Each upgrade is answered by `answers` in turn (a status, or `{ status, body }`
 *  a refusal), else 101 and the history; `closeWith` ({ code, reason }) closes each socket past the first (the TUI's,
 *  after the wait's probe) once its history is out, or with `closeOnce` the first of them alone. The read says what `run`
 *  holds, the test's to change, or what `reads(n, seen)` gives for the nth read; the TUI's dials are taken after `dialMs`; each upgrade is noted with `wake` where it asked to wake the run. */
async function standIn(t, { agents = {}, hosted = false, answers = [], closeWith, closeOnce = false, status = "running", pending, reads, dialMs = 0, onCreate, onMessage, history, timeline } = {}) {
  const seen = { requests: [], made: [], creates: [], upgrades: [], wakes: [], messages: [], ws: [], cancels: 0, reads: 0 };
  const run = { run_id: "run-7", status, pending };
  let closes = 0;
  const sockets = new Set();
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    seen.requests.push(`${req.method} ${req.url}`);
    if (req.headers.authorization !== `Bearer ${TOKEN}`) return res.writeHead(401).end();
    const json = (code, value) => res.writeHead(code, { "content-type": "application/json" }).end(JSON.stringify(value));
    const notFound = () => json(404, { error: { code: "not_found", message: "no such thing" } });
    if (req.url === "/v2/capabilities") return hosted ? json(200, { hosted: true, places: { default_place: null } }) : notFound();
    if (req.url === "/v2/caller") return json(200, { workspace: { id: "ws-1" } });
    if (req.method === "GET" && req.url.startsWith("/v2/agents?")) return json(200, { agents: req.url.includes("archived=true") ? [] : Object.entries(agents).map(([agent_id, definition]) => ({ agent_id, definition })) });
    if (req.method === "POST" && req.url === "/v2/agents") {
      const { definition } = JSON.parse(body);
      seen.made.push(definition);
      agents[definition.id] = definition;
      return json(201, { agent_id: definition.id });
    }
    const agent = /^\/v2\/agents\/([^/]+)(\/runs)?$/.exec(req.url);
    if (agent && !Object.hasOwn(agents, agent[1])) return notFound();
    if (agent && req.method === "GET" && !agent[2]) return json(200, { agent_id: agent[1], revision: "rev-1", definition: agents[agent[1]] });
    if (agent && req.method === "POST") {
      const entry = { agent: agent[1], body: JSON.parse(body) };
      seen.creates.push(entry);
      if (onCreate) return onCreate(entry, { req, res, json, seen });
      return json(201, { run_id: "run-7", status: "queued" });
    }
    if (req.method === "GET" && req.url === "/v2/runs/run-7") {
      const read = reads?.(++seen.reads, seen);
      return read === null ? json(503, { error: { message: "read refused" } }) : json(200, read ?? run);
    }
    if (req.method === "GET" && req.url.startsWith("/v2/runs/run-7/timeline?")) {
      const after = Number(new URL(req.url, "http://x").searchParams.get("after"));
      if (timeline) return timeline(after, { json, res });
      return json(200, { rows: [], has_more: false, next_after: 0 });
    }
    if (req.method === "POST" && req.url === "/v2/runs/run-7/messages") {
      const entry = { body: JSON.parse(body), key: req.headers["idempotency-key"] };
      seen.messages.push(entry);
      if (onMessage) return onMessage(entry, { req, res, json, run, seen });
      return json(202, { message_id: `m-${seen.messages.length}`, status: "queued" });
    }
    if (req.method === "POST" && req.url === "/v2/runs/run-7/cancel") return (seen.cancels += 1), json(202, { already_terminal: false });
    notFound();
  });
  server.on("upgrade", async (req, socket) => {
    if (seen.upgrades.length && dialMs) await sleep(dialMs);
    seen.upgrades.push({ url: req.url, authorization: req.headers.authorization, agent: req.headers["user-agent"] });
    seen.wakes.push(req.headers["agentrun-wake"] !== undefined);
    sockets.add(socket);
    socket.on("error", () => {}).on("data", (chunk) => {
      if ((chunk[0] & 0x0f) === 1) seen.ws.push(chunk);
    });
    const answer = typeof answers === "function" ? await answers(seen.upgrades.length, seen) : answers.shift();
    const refusal = typeof answer === "number" ? { status: answer } : typeof answer === "object" ? answer : undefined;
    if (refusal) return socket.end(`HTTP/1.1 ${refusal.status} No\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(refusal.body ?? "")}\r\n\r\n${refusal.body ?? ""}`);
    const accept = createHash("sha1").update(`${req.headers["sec-websocket-key"]}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest("base64");
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
    if (answer === "silent-drop") return void socket.destroy();
    if (answer === "silent") return;
    if (answer === "silent-echo") return void socket.on("data", (chunk) => chunk[0] === 0x88 && socket.end(frame(8, Buffer.from([0x03, 0xe8]))));
    if (answer === "late") {
      let sent = false;
      const send = () => !sent && socket.writable && ((sent = true), socket.write(frame(1, JSON.stringify(HISTORY))));
      socket.once("data", () => (send(), socket.end()));
      setTimeout(send, 600).unref();
      return;
    }
    const payload = typeof history === "function" ? history(seen.upgrades.length, seen) : HISTORY;
    socket.write(frame(1, JSON.stringify(payload)));
    if (closeWith && seen.upgrades.length > 1 && !(closeOnce && closes++)) {
      setTimeout(() => {
        if (!socket.writable) return;
        seen.closed = true;
        if (closeWith.code === 1006) return void socket.destroy();
        socket.end(frame(8, Buffer.concat([Buffer.from([closeWith.code >> 8, closeWith.code & 0xff]), Buffer.from(closeWith.reason)])));
      }, 300);
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => (sockets.forEach((socket) => socket.destroy()), server.closeAllConnections(), server.close()));
  return { seen, run, sockets, base: `http://127.0.0.1:${server.address().port}/v2` };
}

/** `agentrun pi ARGV` in this process, as main runs it, on a terminal of its own (a TTY) where the real TUI draws:
 *  `{ code, term, err }`, `code` its exit once it ends. Ended at the test's end whatever happened (Ctrl+D). `gitDir`: the
 *  checkout it runs in (none: no GitHub repo). */
function pi(t, argv, { gitDir, readyMs, awayMs = 80, postMs = 1_000, watchMs = 500, pausedPollMs = 700, attachBackoffMs = 30, redialMs = 50 } = {}) {
  const { dir, env } = scratch("pi");
  const term = terminal();
  const said = [];
  const io = { stdin: { isTTY: true }, stdout: { isTTY: true, write: () => true }, stderr: { write: (text) => said.push(String(text)) } };
  const entry = {
    ...PI,
    ...(readyMs !== undefined ? { readyMs } : {}),
    awayMs,
    postMs,
    watchMs,
    pausedPollMs,
    attachBackoffMs,
    loadTui: async () => ((tui) => ({ ...tui, runPiTui: (options) => tui.runPiTui({ ...options, terminal: term, redialMs }) }))(await import("../lib/pi-tui.mjs")),
  };
  let over = false;
  const code = runLocal(entry, ["pi", ...argv], { ...env, AGENTRUN_API_KEY: TOKEN, GIT_DIR: gitDir ?? join(dir, "no-checkout") }, io).finally(() => (over = true));
  t.after(async () => (over || (term.type("\x03"), term.type("\x04")), await code));
  return { code, term, env, err: () => said.join(""), over: () => over };
}

/** Until `run`'s TUI drew the history, or the command ended (its exit is the test's to check). */
const drawn = (run) => until(async () => run.over() || (await run.term.screen()).includes("hello from the history"), "the history drawn");

/** `promise`'s value, or "still going" past `ms`: a command that dials on where it should end fails an assertion. */
const within = (promise, ms = 10_000) => Promise.race([promise, sleep(ms, "still going", { ref: false })]);

const SANDBOX = { harness: "pi", computer: { kind: "sandbox", provider: "docker" } };

for (const [label, harness, computer] of [
  ["pi on the runner", "pi"],
  ["pi with a browser", "pi", { kind: "browser" }],
  ["Claude Code on the runner", "claude-agent"],
  ["an unreadable agent on the runner", undefined],
]) {
  for (const args of [["--run", "run-7"], ["--continue"]]) {
    for (const task of [[], ["--task", "go on"]]) {
      test(`pi ${[...args, ...task].join(" ")} names the next command for an ended run (${label})`, async (t) => {
        const agents = harness ? { helper: { harness } } : {};
        const { base, seen, run } = await standIn(t, { agents, status: "completed", answers: [403] });
        Object.assign(run, { agent_id: "helper", revision: "rev-1", place: { mode: "runner" } });
        if (computer) run.computer = computer;
        const { env } = scratch("pi");
        keepLastRun(env, "pi", { base }, run.run_id);
        let err = "";
        const io = { stdin: { isTTY: true }, stdout: { isTTY: true }, stderr: { write: (text) => (err += text) } };
        const code = await runLocal(PI, ["pi", ...args, ...task, "--base-url", base], { ...env, AGENTRUN_API_KEY: TOKEN }, io);
        assert.equal(code, 1);
        assert.deepEqual(seen.requests, ["GET /v2/runs/run-7", "GET /v2/agents/helper"]);
        assert.deepEqual(seen.upgrades, []);
        assert.equal(err, harness === "claude-agent"
          ? `This run is on Claude Code, which \`agentrun pi\` can't open. Use \`agentrun claude --run run-7 --base-url ${base}\`.\n`
          : `\`agentrun pi\` can't open run run-7: pi's terminal needs a run in a sandbox.\nagentrun runs message run-7 --content TEXT --base-url ${base}\n`);
      });
    }
  }
}

for (const [label, reads] of [
  ["a sandbox", () => ({ status: "running", computer: { kind: "sandbox" } })],
  ["a sandbox computer on the runner", () => ({ status: "running", computer: { kind: "sandbox" }, place: { mode: "runner" } })],
  ["a sandbox place", () => ({ status: "running", place: { mode: "sandbox", box: "docker" } })],
  ["neither computer nor place", () => ({ status: "running" })],
  ["a failed read", (n) => n === 1 ? null : undefined],
]) test(`pi --run attaches with ${label}`, async (t) => {
  const { base } = await standIn(t, { reads });
  const run = pi(t, ["--run", "run-7", "--base-url", base]);
  await drawn(run);
  assert.equal(run.over(), false, run.err());
  run.term.type("\x04");
  assert.equal(await within(run.code), 0, run.err());
});

test("agentrun pi with no flags on AgentRun cloud: the pi agent made for you on a sandbox, on particle-1, a blank run of it, its TUI attached at /attach/pi on the CLI's key; Ctrl+D leaves the run going and says how to come back", { timeout: 60_000 }, async (t) => {
  const { seen, base } = await standIn(t, { hosted: true });
  const run = pi(t, ["--base-url", base]);
  await drawn(run);
  run.term.type("\x04");
  assert.equal(await within(run.code), 0, run.err());
  const [made] = seen.made;
  assert.equal(made.harness, "pi");
  assert.equal(made.model, "agent-model/particle-1", "named by its provider: the cloud refuses a bare id");
  assert.equal(made.computer.kind, "sandbox", "a sandbox named in its definition");
  assert.equal(made.place.mode, "sandbox");
  assert.deepEqual(seen.creates, [{ agent: made.id, body: { input: { content: "" } } }], "a regular run, blank: its first turn the TUI's first message");
  assert.ok(seen.upgrades.length >= 2, "the wait for the session, then the TUI's socket");
  for (const upgrade of seen.upgrades) assert.deepEqual(upgrade, { url: "/v2/runs/run-7/attach/pi", authorization: `Bearer ${TOKEN}`, agent: CLI_USER_AGENT });
  assert.equal(seen.cancels, 0, "a leave cancels nothing");
  assert.ok(run.err().includes(`agentrun pi: run run-7 keeps its conversation, so you can continue with agentrun pi --run run-7 --base-url ${base}\n`), run.err());
});

test("agentrun pi's own agent for a GitHub checkout runs on a sandbox, on the server's own model; an agent with no sandbox is refused before any run", { timeout: 60_000 }, async (t) => {
  const { dir } = scratch("pi-repo");
  const { seen, base } = await standIn(t);
  const run = pi(t, ["--base-url", base], { gitDir: checkout(dir, "git@github.com:acme/widget.git") });
  await drawn(run);
  run.term.type("\x04");
  assert.equal(await within(run.code), 0, run.err());
  assert.deepEqual(seen.made.map(({ id, harness, computer, model, repo }) => ({ id, harness, computer, model, repo })), [{ id: "widget", harness: "pi", computer: { kind: "sandbox", provider: "e2b" }, model: undefined, repo: "acme/widget" }]);
  assert.deepEqual(seen.creates.map((create) => create.agent), ["widget"]);

  const plain = await standIn(t, { agents: { plain: { harness: "pi", computer: { kind: "none" } }, unplaced: {} } });
  for (const agent of ["plain", "unplaced"]) {
    const refused = pi(t, ["--agent", agent, "--base-url", plain.base]);
    assert.equal(await within(refused.code), 2, refused.err());
    assert.match(refused.err(), new RegExp(`agent ${agent} has no sandbox \\(.*\\), and the server attaches pi's TUI only to a pi run on a sandbox, so no run was started`));
  }
  assert.deepEqual(plain.seen.creates, [], "no run started");
});

test("/session includes the server flag needed to reattach", async (t) => {
  const stand = await standIn(t);
  const run = joined(t, stand);
  await drawn(run);
  say(run, "/session");
  await shows(run, `agentrun pi --run run-7 --base-url ${stand.base}`, 3000);
  assert.equal(run.over(), false);
});

test("agentrun pi --run attaches to the run with no start, and its leave cancels nothing", { timeout: 60_000 }, async (t) => {
  const { seen, base } = await standIn(t);
  const run = pi(t, ["--run", "run-7", "--base-url", base]);
  await drawn(run);
  run.term.type("\x04");
  assert.equal(await within(run.code), 0, run.err());
  assert.deepEqual(seen.requests.filter((request) => request.startsWith("POST")), [], "nothing started or cancelled");
  for (const upgrade of seen.upgrades) assert.deepEqual(upgrade, { url: "/v2/runs/run-7/attach/pi", authorization: `Bearer ${TOKEN}`, agent: CLI_USER_AGENT });
});

test("a server gone for longer than a first attach is tried is dialed until it is back: the TUI stays, its typed text kept", { timeout: 60_000 }, async (t) => {
  // The wait's probe and the TUI's first socket taken, that one closed as a restart does, then five dials refused in passing.
  const { seen, base } = await standIn(t, { answers: [undefined, undefined, 503, 503, 503, 503, 503], closeWith: { code: 1012, reason: "restarting" } });
  const run = pi(t, ["--run", "run-7", "--base-url", base]);
  await drawn(run);
  run.term.type("half a thought");
  await until(() => run.over() || seen.upgrades.length >= 8, "a dial taken again", 45_000);
  assert.equal(run.over(), false, run.err());
  assert.ok((await run.term.screen()).includes("half a thought"), "the editor's text");
  run.term.type("\x03");
  run.term.type("\x04");
  assert.equal(await within(run.code), 0, run.err());
});

test("a refused attach ends agentrun pi in the server's words made inert, never dialed again; the command's own run is cancelled, a --run one never", { timeout: 90_000 }, async (t) => {
  // The words with an escape, a bell and a right-to-left mark: none reaches the person's terminal.
  const body = JSON.stringify({ error: { code: "forbidden", message: "no\u001b]0;pwned\u0007 way\u200f" } });
  const agents = { box: SANDBOX };
  // Refused at the TUI's dial, past the wait's probe.
  for (const argv of [["--agent", "box"], ["--run", "run-7"]]) {
    const { seen, base } = await standIn(t, { agents: { ...agents }, answers: [101, { status: 403, body }] });
    const run = pi(t, [...argv, "--base-url", base]);
    assert.equal(await within(run.code), 1, run.err());
    assert.equal(seen.upgrades.length, 2, "the wait's probe and the TUI's one dial: never dialed again");
    assert.match(run.err(), /^agentrun pi: no \]0;pwned way$/m);
    assert.doesNotMatch(run.err(), /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u200b-\u200f]/);
    assert.equal(seen.cancels, argv[0] === "--agent" ? 1 : 0, argv.join(" "));
    if (argv[0] === "--run") assert.match(run.err(), /To attach again: agentrun pi --run run-7/);
  }
  // Refused at the wait for the session, before any TUI.
  for (const argv of [["--agent", "box"], ["--run", "run-7"]]) {
    const { seen, base } = await standIn(t, { agents: { ...agents }, answers: [{ status: 403, body }] });
    const run = pi(t, [...argv, "--base-url", base]);
    assert.equal(await within(run.code), 1, run.err());
    assert.match(run.err(), /^no \]0;pwned way$/m);
    assert.doesNotMatch(run.err(), /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u200b-\u200f]/);
    assert.equal(seen.cancels, argv[0] === "--agent" ? 1 : 0, argv.join(" "));
  }
});

test("the server's close of the TUI's socket is said with its reason made inert, its run left going once the TUI was attached; the run's end is said as one", { timeout: 60_000 }, async (t) => {
  const closed = await standIn(t, { agents: { box: SANDBOX }, closeWith: { code: 4403, reason: "nope\u001b[2J\u0007\u200b!" } });
  const run = pi(t, ["--agent", "box", "--base-url", closed.base]);
  assert.equal(await within(run.code), 1, run.err());
  assert.ok(run.err().includes("agentrun pi: nope[2J!\n"), JSON.stringify(run.err()));
  assert.doesNotMatch(run.err(), /To attach again/);
  assert.equal(closed.seen.cancels, 0, "the run had drawn its history: never cancelled");

  const over = await standIn(t, { agents: { box: SANDBOX }, closeWith: { code: 1000, reason: "the run ended" }, status: "completed" });
  const ended = pi(t, ["--agent", "box", "--base-url", over.base]);
  assert.equal(await within(ended.code), 0, ended.err());
  assert.match(ended.err(), /^agentrun pi: run run-7 ended \(completed\): its pi session with it$/m);
  assert.match(ended.err(), /^  To go on with it: agentrun pi --run run-7 --base-url http:\S+$/m);
  assert.equal(over.seen.cancels, 0);
});

terminalEnds("pi", "pi", async (t, run, watch) => {
  const { base } = await standIn(t, {
    closeWith: watch ? undefined : { code: 1000, reason: "the run ended" },
    reads: (_, seen) => watch || seen.closed ? run : undefined,
  });
  const command = pi(t, ["--run", "run-7", "--base-url", base]);
  if (run?.pending?.kind === "stopped") {
    await shows(command, STOPPED_NOTICE);
    assert.equal(command.over(), false, command.err());
    command.term.type("\x04");
  }
  return { code: await within(command.code), err: command.err(), base };
});

test("a run with no session to dial again is read for why: one that waits for an approval keeps the TUI, which says so and attaches once it goes on; at its cap, the raise is said; ended, its end", { timeout: 60_000 }, async (t) => {
  const gone = { status: 404 };
  const asked = await standIn(t, { agents: { box: SANDBOX }, answers: [101, gone, gone], status: "input_required", pending: { kind: "approval", tool: "bash" } });
  const run = pi(t, ["--run", "run-7", "--base-url", asked.base], { awayMs: 250 });
  await until(async () => run.over() || (await run.term.screen()).includes("waits for your approval of bash in the console"), "the approval said");
  await drawn(run);
  assert.equal(run.over(), false, run.err());
  assert.equal(asked.seen.upgrades.length, 4, "the wait's probe, then the TUI's dials until the run had a session again");

  // Left while it waits: what it waits for is said, never that it ends in a short while.
  const parked = await standIn(t, { agents: { box: SANDBOX }, answers: [101, ...Array(20).fill(gone)], status: "input_required", pending: { kind: "approval", tool: "bash" } });
  const left = pi(t, ["--run", "run-7", "--base-url", parked.base]);
  await until(async () => left.over() || (await left.term.screen()).includes("waits for your approval of bash"), "the approval said");
  left.term.type("\x04");
  assert.equal(await within(left.code), 0, left.err());
  assert.match(left.err(), /^agentrun pi: run run-7 waits for your approval of bash in the console, and goes on once it has your answer\. To attach again then: agentrun pi --run run-7/m);
  assert.doesNotMatch(left.err(), /then ends/);

  const capped = await standIn(t, { agents: { box: SANDBOX }, answers: [101, gone], status: "input_required", pending: { kind: "budget", cap_usd: 0.15, suggested_cap_usd: 0.18 } });
  const atCap = pi(t, ["--run", "run-7", "--base-url", capped.base]);
  assert.equal(await within(atCap.code), 1, atCap.err());
  assert.match(atCap.err(), /^agentrun pi: run run-7 is paused at its cap\. To go on: agentrun runs raise-cap run-7 --max-cost-usd 0\.18 --base-url http:\S+, then attach again\.$/m);

  const over = await standIn(t, { agents: { box: SANDBOX }, answers: [101, gone], status: "failed" });
  const ended = pi(t, ["--run", "run-7", "--base-url", over.base]);
  assert.equal(await within(ended.code), 0, ended.err());
  assert.match(ended.err(), /^agentrun pi: run run-7 ended \(failed\): its pi session with it$/m);
});

const PAUSED = { code: 1000, reason: "the run is paused" };
const PAUSED_FOOTER = "paused, press Enter to wake it";
/** Until `run`'s footer says paused. */
const saidPaused = (run, ms) => until(async () => run.over() || (await run.term.screen()).includes(PAUSED_FOOTER), "the paused footer", ms);

test("a paused run keeps the TUI open and undialed; Enter wakes it, its dial alone asking for that; a message from elsewhere has it dialed again with no wake", { timeout: 60_000 }, async (t) => {
  const stand = await standIn(t, { closeWith: PAUSED, closeOnce: true });
  stand.run.idle_paused = true;
  const run = pi(t, ["--run", "run-7", "--base-url", stand.base]);
  await saidPaused(run);
  await sleep(800);
  assert.equal(run.over(), false, run.err());
  assert.deepEqual(stand.seen.wakes, [true, false], "the command's own wait, then the TUI's dial: none since the pause");
  delete stand.run.idle_paused;
  run.term.type("\r");
  await until(async () => run.over() || (stand.seen.wakes.length === 3 && !(await run.term.screen()).includes("waking")), "the wake");
  assert.deepEqual(stand.seen.wakes, [true, false, true]);

  const elsewhere = await standIn(t, { closeWith: PAUSED, closeOnce: true });
  elsewhere.run.idle_paused = true;
  const other = pi(t, ["--run", "run-7", "--base-url", elsewhere.base]);
  await saidPaused(other);
  delete elsewhere.run.idle_paused;
  await until(() => other.over() || elsewhere.seen.wakes.length === 3, "the dial once it is woken", 20_000);
  assert.deepEqual(elsewhere.seen.wakes, [true, false, false], "a redial by itself wakes nothing");
  await until(async () => !(await other.term.screen()).includes(PAUSED_FOOTER), "the footer");
});

test("a pause the TUI did not hear is found by a read, the socket still open or lost; Ctrl+D then leaves the run paused and says how to come back", { timeout: 60_000 }, async (t) => {
  // The socket stays open: the watching read says it.
  const open = await standIn(t);
  const run = pi(t, ["--run", "run-7", "--base-url", open.base]);
  await drawn(run);
  open.run.idle_paused = true;
  await saidPaused(run);
  run.term.type("\x04");
  assert.equal(await within(run.code), 0, run.err());
  assert.ok(run.err().includes(`agentrun pi: run run-7 stays paused; a message wakes it. To attach again: agentrun pi --run run-7 --base-url ${open.base}\n`), run.err());
  assert.doesNotMatch(run.err(), /then ends/);
  assert.deepEqual(open.seen.wakes, [true, false]);

  // The connection lost: the dial finds no session, and its read says why. No dial follows it.
  const lost = await standIn(t, { answers: [undefined, undefined, ...Array(20).fill({ status: 404 })], closeWith: { code: 1012, reason: "restarting" }, closeOnce: true });
  lost.run.idle_paused = true;
  const gone = pi(t, ["--run", "run-7", "--base-url", lost.base], { watchMs: 1_000 });
  await saidPaused(gone);
  await sleep(400);
  assert.deepEqual(lost.seen.wakes, [true, false, false], "one dial found it paused");
  gone.term.type("\x04");
  assert.equal(await within(gone.code), 0, gone.err());
  assert.match(gone.err(), /run run-7 stays paused/);
});

test("a run whose session closes before its end is written is read until it is: its end and the message it did not take are said after the TUI", { timeout: 60_000 }, async (t) => {
  let old = 3;
  const going = { run_id: "run-7", status: "running" };
  const over = { run_id: "run-7", status: "cancelled", refused_messages: [{ message_id: "m-3", reason: "The run was cancelled, so it did not run.", refused_at: "2026-12-24T05:00:00Z" }] };
  // Its socket closes 300 ms after the history: the TUI's first read is before, the ones the close asks for after.
  let closedAt;
  const reads = (_n, seen) => (seen.upgrades.length > 1 && (closedAt ??= Date.now() + 250) < Date.now() && old-- <= 0 ? over : going);
  const { base } = await standIn(t, { closeWith: { code: 1000, reason: "the run ended" }, reads });
  const run = pi(t, ["--run", "run-7", "--base-url", base]);
  assert.equal(await within(run.code), 0, run.err());
  assert.ok(old < 0, "read past the reads that came too early");
  assert.match(run.err(), /^agentrun: message m-3 to this run: The run was cancelled, so it did not run\.$/m);
  assert.match(run.err(), /^agentrun pi: run run-7 ended \(cancelled\)/m);
});

test("a run just woken that still reads as paused at the first read keeps its history and its socket", { timeout: 60_000 }, async (t) => {
  const paused = { run_id: "run-7", status: "running", idle_paused: true };
  // The TUI's first read says paused, answered before its dial is taken; the ones after do not.
  let first;
  const reads = (n, seen) => (seen.upgrades.length > 0 && (first ??= n) === n ? paused : undefined);
  const { seen, base } = await standIn(t, { reads, dialMs: 500 });
  const run = pi(t, ["--run", "run-7", "--base-url", base]);
  await drawn(run);
  await until(() => run.over() || first !== undefined, "the first read");
  await sleep(600);
  assert.equal(run.over(), false, run.err());
  const screen = await run.term.screen();
  assert.ok(screen.includes("hello from the history") && !screen.includes(PAUSED_FOOTER), screen);
  assert.equal(seen.upgrades.length, 2, "the wait's probe and the TUI's one dial");
});

test("an attach that opens, closes with no frame, and is then refused 503 for good ends within the first-frame bound in plain words: the command's own run is cancelled once, a --run one never", { timeout: 60_000 }, async (t) => {
  const answers = (n) => (n === 1 ? undefined : n === 2 ? "silent-drop" : 503);
  for (const argv of [["--agent", "box"], ["--run", "run-7"]]) {
    const { seen, base } = await standIn(t, { agents: { box: SANDBOX }, answers });
    const run = pi(t, [...argv, "--base-url", base], { readyMs: 400 });
    assert.equal(await within(run.code, 5_000), 1, run.err());
    assert.ok(seen.upgrades.length >= 3, `expected 503 dials after silent close, saw ${seen.upgrades.length}`);
    assert.match(run.err(), /^agentrun pi: run run-7's pi session did not come up in time\.$/m);
    assert.equal(seen.cancels, argv[0] === "--agent" ? 1 : 0, argv.join(" "));
    if (argv[0] === "--run") assert.match(run.err(), /To attach again: agentrun pi --run run-7/);
    else assert.doesNotMatch(run.err(), /To attach again/);
  }
});

test("SIGTERM or SIGHUP after the terminal is drawn and before the first frame cancels the command's own run once (SIGHUP prints nothing); SIGTERM after the first frame cancels nothing", { timeout: 60_000 }, async (t) => {
  const silent = (n) => (n === 1 ? undefined : "silent");
  for (const signal of ["SIGTERM", "SIGHUP"]) {
    const { seen, base } = await standIn(t, { agents: { box: SANDBOX }, answers: silent });
    const run = pi(t, ["--agent", "box", "--base-url", base]);
    await until(async () => run.over() || (seen.upgrades.length >= 2 && (await run.term.screen()).includes("pi on AgentRun, run run-7")), `the terminal drawn before ${signal}`);
    const before = run.err();
    process.emit(signal, signal);
    assert.equal(await within(run.code, 5_000), 1, run.err());
    assert.equal(seen.cancels, 1, signal);
    if (signal === "SIGHUP") assert.equal(run.err(), before, "SIGHUP prints nothing");
  }

  const after = await standIn(t, { agents: { box: SANDBOX } });
  const run = pi(t, ["--agent", "box", "--base-url", after.base]);
  await drawn(run);
  process.emit("SIGTERM", "SIGTERM");
  assert.equal(await within(run.code, 5_000), 1, run.err());
  assert.equal(after.seen.cancels, 0, "SIGTERM after the first frame cancels nothing");
});

test("paused runs and runs waiting for a person before the first frame are not bounded by the first-frame timeout", { timeout: 60_000 }, async (t) => {
  const waiting = await standIn(t, { answers: (n) => (n === 1 ? undefined : 404), status: "input_required", pending: { kind: "approval", tool: "bash" } });
  const asked = pi(t, ["--run", "run-7", "--base-url", waiting.base], { readyMs: 250 });
  await until(async () => asked.over() || (await asked.term.screen()).includes("waits for your approval of bash"), "the approval said");
  await sleep(400);
  assert.equal(asked.over(), false, asked.err());
  asked.term.type("\x04");
  assert.equal(await within(asked.code, 5_000), 0, asked.err());

  const asleep = await standIn(t, { answers: (n) => (n === 1 ? undefined : 404) });
  asleep.run.idle_paused = true;
  const paused = pi(t, ["--run", "run-7", "--base-url", asleep.base], { readyMs: 250 });
  await saidPaused(paused);
  await sleep(400);
  assert.equal(paused.over(), false, paused.err());
  paused.term.type("\x04");
  assert.equal(await within(paused.code, 5_000), 0, paused.err());
});

test("an attach that opens and stays silent ends within the first-frame bound in plain words: the command's own run is cancelled once, a --run one never", { timeout: 60_000 }, async (t) => {
  for (const [argv, silent] of [["--agent", "box"], ["--run", "run-7"]].flatMap((argv) => [[argv, "silent"], [argv, "silent-echo"]])) {
    const { seen, base } = await standIn(t, { agents: { box: SANDBOX }, answers: (n) => (n === 1 ? undefined : silent) });
    const run = pi(t, [...argv, "--base-url", base], { readyMs: 300 });
    assert.equal(await within(run.code, 3_000), 1, run.err());
    assert.match(run.err(), /^agentrun pi: run run-7's pi session did not come up in time\.$/m);
    assert.equal(seen.cancels, argv[0] === "--agent" ? 1 : 0, argv.join(" "));
    if (argv[0] === "--run") assert.match(run.err(), /To attach again: agentrun pi --run run-7/);
    else assert.doesNotMatch(run.err(), /To attach again/);
  }
});

test("a first frame arriving after the first-frame bound on an open connection still ends in plain words and cancels the command's own run once", { timeout: 60_000 }, async (t) => {
  const { seen, base } = await standIn(t, { agents: { box: SANDBOX }, answers: (n) => (n === 1 ? undefined : "late") });
  const run = pi(t, ["--agent", "box", "--base-url", base], { readyMs: 300 });
  assert.equal(await within(run.code, 3_000), 1, run.err());
  assert.match(run.err(), /^agentrun pi: run run-7's pi session did not come up in time\.$/m);
  assert.equal(seen.cancels, 1);
  assert.doesNotMatch(run.err(), /To attach again/);
});

const ENDED_NOTICE = "agentrun: the run has ended. Its conversation is kept; send a message to go on with it.";

const STOPPED_NOTICE = "agentrun: the run was stopped. Its conversation is kept; send a message to go on with it.";
const STOPPED = { status: "input_required", pending: { kind: "stopped" } };

for (const how of ["on read", "on close", "with the socket still open"]) test(`a stopped run ${how} takes the next message once and rejoins`, { timeout: 60_000 }, async (t) => {
  const stand = await standIn(t, {
    ...(how === "on read" ? STOPPED : {}),
    closeWith: how === "on close" ? { code: 1000, reason: "the run ended" } : undefined,
    closeOnce: true,
    reads: (_, seen) => seen.closed && !seen.messages.length ? STOPPED : undefined,
    answers: (n, seen) => n > 1 && (how === "on read" || seen.closed) && !seen.messages.length ? 404 : undefined,
    history: (n, seen) => seen.messages.length ? { ...HISTORY, history: [{ role: "user", content: "rejoined history", timestamp: 2 }] } : HISTORY,
    onMessage: (_entry, { json, run }) => {
      run.status = "running";
      delete run.pending;
      json(202, { message_id: "m-1", status: "queued" });
    },
  });
  const run = joined(t, stand, { watchMs: how === "on close" ? 30_000 : 500 });
  if (how === "with the socket still open") {
    await drawn(run);
    Object.assign(stand.run, STOPPED);
  }
  await shows(run, STOPPED_NOTICE);
  assert.equal(run.over(), false, run.err());
  const screen = await onOneLine(run);
  assert.ok(screen.includes("ended, send a message to continue"), screen);
  if (how !== "on read") assert.match(screen, /hello from the history/);
  say(run, "continue the report");
  await shows(run, "rejoined history");
  assert.equal(run.over(), false, run.err());
  assert.deepEqual(stand.seen.messages.map((m) => m.body), [{ content: "continue the report" }]);
  assert.ok(stand.seen.messages[0].key);
  assert.equal(stand.seen.ws.length, 0);
});

test("an expired run ends the terminal", async (t) => {
  const stand = await standIn(t, { status: "expired" });
  const run = joined(t, stand);
  assert.equal(await within(run.code), 0, run.err());
  assert.match(run.err(), /run run-7 ended \(expired\)/);
});

test("completed run while away keeps the terminal open with the notice once; next message is one POST with a key, rejoins once, and the same words later are a new message", { timeout: 60_000 }, async (t) => {
  let phase = "open";
  const stand = await standIn(t, {
    answers: (n) => (n <= 2 ? undefined : phase === "completed" ? 404 : undefined),
    closeWith: { code: 1006, reason: "" },
    onMessage: (_entry, { json, run }) => {
      phase = "rejoined";
      run.status = "running";
      return json(202, { message_id: `m-${stand.seen.messages.length}`, status: "queued" });
    },
    history: (_n, seen) => ({
      history: [...HISTORY.history, ...seen.messages.map((m, i) => ({ role: "user", content: m.body.content, timestamp: i + 2 }))],
      open: false,
      model: PI_MODEL,
    }),
  });
  // Drop after first TUI attach -> 404 -> run reads completed.
  const run = pi(t, ["--run", "run-7", "--base-url", stand.base]);
  await drawn(run);
  phase = "completed";
  stand.run.status = "completed";
  await until(async () => run.over() || (await run.term.screen()).replace(/\s+/g, " ").includes(ENDED_NOTICE), "the ended notice");
  await sleep(600);
  assert.equal(run.over(), false, run.err());
  const firstScreen = (await run.term.screen()).replace(/\s+/g, " ");
  assert.equal(firstScreen.split(ENDED_NOTICE).length - 1, 1, "notice said once");

  // Row 2: next message is one POST with a key, terminal joins again, message stands once.
  run.term.type("keep going");
  run.term.type("\r");
  await until(async () => run.over() || (stand.seen.messages.length === 1 && (await run.term.screen()).includes("keep going")), "the continuation drawn");
  await sleep(200);
  assert.equal(stand.seen.messages.length, 1);
  assert.deepEqual(stand.seen.messages[0].body, { content: "keep going" });
  assert.ok(stand.seen.messages[0].key, "Idempotency-Key present");
  assert.equal(stand.seen.ws.length, 0, "not sent again over WebSocket");
  assert.equal((await run.term.screen()).split("keep going").length - 1, 1, "message stands once");

  // Same words typed later after ending again are a new message with a new key.
  phase = "completed";
  stand.run.status = "completed";
  await until(() => run.over() || stand.seen.upgrades.length >= 4, "the second drop");
  await until(async () => run.over() || (await run.term.screen()).includes("ended, send a message to continue"), "parked again");
  run.term.type("keep going");
  run.term.type("\r");
  await until(() => run.over() || stand.seen.messages.length === 2, "the second POST");
  assert.notEqual(stand.seen.messages[1].key, stand.seen.messages[0].key, "new Idempotency-Key for a new message");
});

test("paused run that then reads completed shows the notice once, Enter alone sends nothing, and a typed message goes out once", { timeout: 60_000 }, async (t) => {
  const stand = await standIn(t, {
    closeWith: PAUSED,
    closeOnce: true,
    onMessage: (_entry, { json, run }) => {
      run.status = "running";
      return json(202, { message_id: `m-${stand.seen.messages.length}`, status: "queued" });
    },
    history: (_n, seen) => ({
      history: [...HISTORY.history, ...seen.messages.map((m, i) => ({ role: "user", content: m.body.content, timestamp: i + 2 }))],
      open: false,
      model: PI_MODEL,
    }),
  });
  stand.run.idle_paused = true;
  const run = pi(t, ["--run", "run-7", "--base-url", stand.base]);
  await saidPaused(run);

  delete stand.run.idle_paused;
  stand.run.status = "completed";
  await until(async () => run.over() || (await run.term.screen()).replace(/\s+/g, " ").includes(ENDED_NOTICE), "the ended notice");
  await sleep(900);
  assert.equal(run.over(), false, run.err());
  const screen = (await run.term.screen()).replace(/\s+/g, " ");
  assert.equal(screen.split(ENDED_NOTICE).length - 1, 1, "notice said once");
  assert.match(screen, /ended, send a message to continue/);

  run.term.type("\r");
  await sleep(300);
  assert.equal(stand.seen.messages.length, 0, "Enter alone sends nothing");
  assert.equal(stand.seen.upgrades.length, 2, "Enter alone does not wake");

  run.term.type("pick up here");
  run.term.type("\r");
  await until(async () => run.over() || (stand.seen.messages.length === 1 && (await run.term.screen()).includes("pick up here")), "the continuation drawn");
  await sleep(200);
  assert.equal(stand.seen.messages.length, 1, "message goes out once");
  assert.deepEqual(stand.seen.messages[0].body, { content: "pick up here" });
  assert.ok(stand.seen.messages[0].key, "Idempotency-Key present");
  assert.equal(stand.seen.ws.length, 0, "not sent again over WebSocket");
});

test("POST refused with 402 and 409 shows the server's words, keeps the text, and gives the next send a new key", { timeout: 60_000 }, async (t) => {
  const refusals = [
    [402, { error: { code: "payment_required", message: "Out of credits." } }],
    [409, { error: { code: "conflict", message: "Run is busy." } }],
  ];
  const stand = await standIn(t, {
    answers: (n) => (n === 1 ? undefined : stand.seen.messages.length >= 3 ? undefined : 404),
    status: "completed",
    onMessage: (_entry, { json, run }) => {
      const next = refusals.shift();
      if (next) return json(next[0], next[1]);
      run.status = "running";
      return json(202, { message_id: "m-3", status: "queued" });
    },
  });
  const run = pi(t, ["--run", "run-7", "--base-url", stand.base]);
  await until(async () => run.over() || (await run.term.screen()).replace(/\s+/g, " ").includes(ENDED_NOTICE), "the ended notice");

  run.term.type("try again");
  run.term.type("\r");
  await until(async () => run.over() || (await run.term.screen()).includes("Out of credits."), "the 402 words");
  assert.match(await run.term.screen(), /try again/, "text kept after 402");

  run.term.type("\r");
  await until(async () => run.over() || (await run.term.screen()).includes("Run is busy."), "the 409 words");
  assert.match(await run.term.screen(), /try again/, "text kept after 409");

  run.term.type("\r");
  await until(() => run.over() || stand.seen.messages.length === 3, "the third POST");
  await drawn(run);
  const keys = stand.seen.messages.map((m) => m.key);
  assert.equal(new Set(keys).size, 3, `expected 3 distinct keys, got ${keys}`);
  const after = (await run.term.screen()).replace(/\s+/g, " ");
  assert.doesNotMatch(after, /Out of credits\./, "402 refusal is not said again after history");
  assert.doesNotMatch(after, /Run is busy\./, "409 refusal is not said again after history");
});

test("POST whose answer is lost repeats with the same Idempotency-Key", { timeout: 60_000 }, async (t) => {
  let dropped = false;
  const stand = await standIn(t, {
    answers: (n) => (n === 1 ? undefined : stand.seen.messages.length >= 2 ? undefined : 404),
    status: "completed",
    onMessage: (_entry, { req, json, run }) => {
      if (!dropped) {
        dropped = true;
        return void req.socket.destroy();
      }
      run.status = "running";
      return json(202, { message_id: "m-1", status: "queued" });
    },
  });
  const run = pi(t, ["--run", "run-7", "--base-url", stand.base]);
  await until(async () => run.over() || (await run.term.screen()).replace(/\s+/g, " ").includes(ENDED_NOTICE), "the ended notice");
  run.term.type("once only");
  run.term.type("\r");
  await until(async () => run.over() || (await run.term.screen()).includes("send the same words again"), "the lost-answer notice");
  assert.match(await run.term.screen(), /once only/, "text kept for repeat");
  run.term.type("\r");
  await until(() => run.over() || stand.seen.messages.length === 2, "the repeated POST");
  await drawn(run);
  assert.equal(stand.seen.messages.length, 2, "two POSTs");
  assert.equal(stand.seen.messages[1].key, stand.seen.messages[0].key, "same Idempotency-Key on repeat");
  const after = (await run.term.screen()).replace(/\s+/g, " ");
  assert.doesNotMatch(after, /may have your message/, "lost-answer line gone once taken");
  assert.doesNotMatch(after, /send the same words again/, "resend prompt gone once taken");
});

const WENT_ON = "agentrun: the run went on meanwhile and answered:";

for (const paused of [false, true]) test(`a run that ${paused ? "pauses idle" : "ends"} again between reads shows one notice above its new answer`, { timeout: 30_000 }, async (t) => {
  const stand = await standIn(t, { answers: (n) => n === 1 ? undefined : 404, status: paused ? "working" : "completed", reads: () => undefined });
  if (paused) Object.assign(stand.run, { state: "idle", idle_paused: true });
  stand.run.result = { final_answer: "Earlier answer." };
  const run = pi(t, ["--run", "run-7", "--base-url", stand.base], { pausedPollMs: 80, watchMs: 80 });
  await shows(run, paused ? PAUSED_FOOTER : ENDED_NOTICE);
  assert.ok(!(await onOneLine(run)).includes(WENT_ON));
  const before = stand.seen.reads;
  stand.run.result = { final_answer: "Later answer." };
  await until(() => stand.seen.reads >= before + 3, "repeated reads of the new answer");
  const screen = await onOneLine(run);
  assert.equal(screen.split(WENT_ON).length - 1, 1, screen);
  assert.equal(screen.split("Later answer.").length - 1, 1, screen);
  assert.ok(screen.includes(WENT_ON + " Later answer."), screen);
  assert.deepEqual(stand.seen.messages, []);
});

test("a turn that ends before the terminal rejoins shows its final answer", { timeout: 60_000 }, async (t) => {
  const stand = await standIn(t, {
    answers: (n) => (n === 1 ? undefined : 404),
    status: "completed",
    onMessage: (_entry, { json, run }) => {
      run.status = "completed";
      run.result = { final_answer: "Done before you rejoined." };
      return json(202, { message_id: "m-1", status: "queued" });
    },
  });
  const run = pi(t, ["--run", "run-7", "--base-url", stand.base]);
  await until(async () => run.over() || (await run.term.screen()).replace(/\s+/g, " ").includes(ENDED_NOTICE), "the ended notice");
  run.term.type("fast turn");
  run.term.type("\r");
  await until(async () => run.over() || (await run.term.screen()).includes("Done before you rejoined."), "the final answer shown");
  assert.equal(run.over(), false, run.err());
  assert.ok(!(await onOneLine(run)).includes(WENT_ON));
});

test("pi --run shows the review once above the prompt even when the reply is empty", { timeout: 30_000 }, async (t) => {
  const { env } = scratch("pi-review");
  const { base, run, seen } = await standIn(t, { status: "completed", answers: [404] });
  run.review = { reason: "Choose a port." };
  const stdin = Object.assign(new PassThrough(), { isTTY: true });
  const stderr = Object.assign(new PassThrough(), { isTTY: true, columns: 80 });
  let said = "";
  stderr.on("data", (text) => (said += text));
  stdin.end("\r");
  const code = await runLocal(PI, ["pi", "--run", "run-7", "--base-url", base], { ...env, AGENTRUN_API_KEY: TOKEN }, { stdin, stderr, stdout: { isTTY: true, write: () => true } });
  assert.equal(code, 1, said);
  assert.equal(seen.messages.length, 0);
  assert.equal(said.split("Choose a port.").length - 1, 1, said);
  assert.ok(said.includes("agentrun pi: Choose a port.\nagentrun pi: run run-7 has ended (completed). Your next message goes on with it:\n"), said);
});

test("a run opened on the question it asks, with no session, is the one --continue opens", { timeout: 60_000 }, async (t) => {
  const stand = await standIn(t, { answers: () => 404, status: "input_required", pending: PORT });
  const run = pi(t, ["--run", "run-7", "--base-url", stand.base]);
  await until(async () => run.over() || (await run.term.screen()).includes("Which port?"), "the question notice");
  run.term.type("\x04");
  assert.equal(await within(run.code), 0, run.err());
  const last = join(run.env.XDG_CACHE_HOME, "agentrun", "last");
  assert.deepEqual(readdirSync(last).map((file) => readFileSync(join(last, file), "utf8")), ["run-7"]);
});

test("a pending question says its words once, sends the typed line as one POST with a key, and rejoins with the answer once", { timeout: 60_000 }, async (t) => {
  const stand = await standIn(t, {
    answers: () => (stand.seen.messages.length >= 1 ? undefined : 404),
    status: "input_required",
    pending: { kind: "question", question: "Which port?", asked_at: "2026-12-28T00:00:00Z" },
    onMessage: (_entry, { json, run }) => {
      run.status = "running";
      delete run.pending;
      return json(202, { message_id: "m-1", status: "queued" });
    },
    history: (_n, seen) => ({
      history: [...HISTORY.history, ...seen.messages.map((m, i) => ({ role: "user", content: m.body.content, timestamp: i + 2 }))],
      open: false,
      model: PI_MODEL,
    }),
  });
  const run = pi(t, ["--run", "run-7", "--base-url", stand.base]);
  const notice = "agentrun: the run asks you: Which port? Your next message here is the answer.";
  await until(async () => run.over() || (await run.term.screen()).replace(/\s+/g, " ").includes(notice), "the question notice");
  await sleep(400);
  assert.equal((await run.term.screen()).replace(/\s+/g, " ").split(notice).length - 1, 1, "question said once");

  run.term.type("8080");
  run.term.type("\r");
  await until(async () => run.over() || (stand.seen.messages.length === 1 && (await run.term.screen()).includes("8080")), "the answer drawn");
  await sleep(200);
  assert.equal(stand.seen.messages.length, 1);
  assert.equal(stand.seen.messages[0].body.content, "8080");
  assert.ok(stand.seen.messages[0].key, "Idempotency-Key present");
  assert.equal(stand.seen.ws.length, 0, "not sent again over WebSocket");
  assert.equal((await run.term.screen()).split("8080").length - 1, 1, "answer stands once");
});

test("a run its host pauses at its question while the TUI is attached: the TUI stays and shows the question, and the next line is its answer", { timeout: 60_000 }, async (t) => {
  const stand = await standIn(t, {
    answers: (_n, seen) => (seen.closed && !seen.messages.length ? 404 : undefined),
    closeWith: { code: 1000, reason: "the run ended" },
    closeOnce: true,
    // The first read after the close is older than the pause.
    reads: (_n, seen) => (seen.closed && !seen.messages.length && (seen.away = (seen.away ?? 0) + 1) > 1
      ? { run_id: "run-7", status: "input_required", pending: { kind: "stopped", pause: "question", question: "Which port?", asked_at: "2026-12-28T00:00:00Z" } } : undefined),
  });
  const run = pi(t, ["--run", "run-7", "--base-url", stand.base]);
  await until(async () => run.over() || (await run.term.screen()).replace(/\s+/g, " ").includes("agentrun: the run asks you: Which port? Your next message here is the answer."), "the question notice");
  assert.equal(run.over(), false, run.err());
  run.term.type("8080");
  run.term.type("\r");
  await until(() => run.over() || stand.seen.messages.length === 1, "the answer sent");
  assert.equal(stand.seen.messages[0]?.body.content, "8080", run.err());
});

test("a question answered elsewhere while text stands in the editor rejoins with nothing sent and the text kept", { timeout: 60_000 }, async (t) => {
  const stand = await standIn(t, {
    answers: () => (stand.run.pending ? 404 : undefined),
    status: "input_required",
    pending: { kind: "question", question: "Which port?", asked_at: "2026-12-28T00:00:00Z" },
  });
  const run = pi(t, ["--run", "run-7", "--base-url", stand.base]);
  await until(async () => run.over() || (await run.term.screen()).includes("Which port?"), "the question notice");
  run.term.type("draft answer");
  await until(async () => (await run.term.screen()).includes("draft answer"), "draft typed");
  stand.run.status = "running";
  delete stand.run.pending;
  await drawn(run);
  assert.deepEqual(stand.seen.messages, [], "no POST sent");
  assert.deepEqual(stand.seen.ws, [], "no WS message sent");
  assert.match(await run.term.screen(), /draft answer/, "editor text kept");
});

test("a line queued during a 1006 cut goes out as one POST when the run reads completed or stopped, and returns to the editor unsent on a question or an approval", { timeout: 90_000 }, async (t) => {
  // Ended while queued -> one POST with a key.
  for (const end of [{ status: "completed" }, STOPPED]) {
    let release;
    const gate = new Promise((resolve) => (release = resolve));
    t.after(() => release());
    const stand = await standIn(t, {
      answers: async (n) => {
        if (n <= 2) return undefined;
        if (n === 3) return await gate, 404;
        return stand.seen.messages.length ? undefined : 404;
      },
      closeWith: { code: 1006, reason: "" },
      closeOnce: true,
      onMessage: (_entry, { json, run }) => {
        run.status = "running";
        return json(202, { message_id: "m-1", status: "queued" });
      },
    });
    const run = pi(t, ["--run", "run-7", "--base-url", stand.base]);
    await drawn(run);
    await until(() => stand.seen.upgrades.length >= 3, "the reconnect dial");
    run.term.type("queued on cut");
    run.term.type("\r");
    await until(async () => (await run.term.screen()).includes("Reconnecting: your message is sent once the run is back."), "the reconnecting notice");
    Object.assign(stand.run, end);
    release();
    await until(() => run.over() || stand.seen.messages.length === 1, "the continuation POST");
    await until(() => run.over() || stand.seen.upgrades.length >= 4, "the rejoin");
    assert.deepEqual(stand.seen.messages.map((m) => m.body), [{ content: "queued on cut" }]);
    assert.ok(stand.seen.messages[0].key, "Idempotency-Key present");
    assert.equal(stand.seen.ws.length, 0);
  }

  // Question or approval while queued -> nothing sent, text back in editor.
  for (const [label, pending, expected] of [
    ["question", { kind: "question", question: "Which env?" }, "Which env?"],
    ["approval", { kind: "approval", tool: "bash" }, "waits for your approval of bash"],
  ]) {
    let release;
    const gate = new Promise((resolve) => (release = resolve));
    t.after(() => release());
    const stand = await standIn(t, {
      answers: async (n) => (n <= 2 ? undefined : (await gate, 404)),
      closeWith: { code: 1006, reason: "" },
      closeOnce: true,
    });
    const run = pi(t, ["--run", "run-7", "--base-url", stand.base]);
    await drawn(run);
    await until(() => stand.seen.upgrades.length >= 3, `${label}: the reconnect dial`);
    run.term.type("not an answer");
    run.term.type("\r");
    await until(async () => (await run.term.screen()).includes("Reconnecting: your message is sent once the run is back."), `${label}: the reconnecting notice`);
    stand.run.status = "input_required";
    stand.run.pending = pending;
    release();
    await until(async () => run.over() || (await run.term.screen()).includes(expected), `${label}: the run's words`);
    await sleep(300);
    assert.deepEqual(stand.seen.messages, [], `${label}: no POST`);
    assert.deepEqual(stand.seen.ws, [], `${label}: no WS prompt`);
    assert.match(await run.term.screen(), /not an answer/, `${label}: text back in editor`);
  }
});

test("leaving while a line waits during reconnect reports unsent on stderr", { timeout: 60_000 }, async (t) => {
  const stand = await standIn(t, {
    answers: (n) => (n <= 2 ? undefined : 503),
    closeWith: { code: 1006, reason: "" },
    closeOnce: true,
  });
  const run = pi(t, ["--run", "run-7", "--base-url", stand.base]);
  await drawn(run);
  await until(() => stand.seen.upgrades.length >= 3, "the reconnect dial");
  run.term.type("never sent");
  run.term.type("\r");
  await until(async () => (await run.term.screen()).includes("Reconnecting: your message is sent once the run is back."), "the waiting notice");
  run.term.type("\x04");
  assert.equal(await within(run.code), 0, run.err());
  assert.match(run.err(), /^agentrun pi: your last message was not sent/m);
});

const onOneLine = async (run) => (await run.term.screen()).replace(/\s+/g, " ");
const withMessages = (_n, seen) => ({ ...HISTORY, history: [...HISTORY.history, ...seen.messages.map((m, i) => ({ role: "user", content: m.body.content, timestamp: i + 2 }))] });
const say = (run, words) => (run.term.type(words), run.term.type("\r"));
const shows = (run, words, ms) => until(async () => run.over() || (await onOneLine(run)).includes(words), words, ms);
const joined = (t, stand, opts) => pi(t, ["--run", "run-7", "--base-url", stand.base], opts);
const PORT = { kind: "question", question: "Which port?", asked_at: "2026-12-28T00:00:00Z" };

test("a connection that stays open with nothing on it once the run completed is let go: the ended notice, and the next message is a POST", { timeout: 60_000 }, async (t) => {
  const stand = await standIn(t);
  const run = joined(t, stand);
  await drawn(run);
  stand.run.status = "completed";
  await shows(run, ENDED_NOTICE, 20_000);
  say(run, "go on");
  await until(() => run.over() || stand.seen.messages.length === 1, "the POST");
  assert.equal(stand.seen.ws.length, 0, "nothing sent on the dead connection");
});

for (const [end, notice] of [[{ status: "completed" }, ENDED_NOTICE], [STOPPED, STOPPED_NOTICE]]) test(`a lost answer after ${end.pending?.kind ?? end.status}, back on the run with the message not in its history: Enter sends it again by POST under the same key`, { timeout: 60_000 }, async (t) => {
  const stand = await standIn(t, {
    answers: () => (stand.run.status === end.status ? 404 : undefined),
    onMessage: (_entry, { req, json, run, seen }) => {
      run.status = "running";
      delete run.pending;
      return seen.messages.length === 1 ? void req.socket.destroy() : json(202, { message_id: "m-1", status: "queued" });
    },
  });
  const run = joined(t, stand);
  await drawn(run);
  Object.assign(stand.run, end);
  await shows(run, notice);
  assert.equal(run.over(), false, run.err());
  say(run, "go on");
  await until(async () => stand.seen.messages.length === 1 && !(await onOneLine(run)).includes(notice), "back on the run");
  await sleep(300);
  run.term.type("\r");
  await until(() => stand.seen.messages.length === 2, "sent again");
  assert.deepEqual(stand.seen.messages[1], stand.seen.messages[0], "the same words and key");
  assert.equal(stand.seen.ws.length, 0, "nothing on the socket");
});

test("a message never answered is given back after a bound; left while it is sent again, stderr says the run may have taken it", { timeout: 60_000 }, async (t) => {
  const stand = await standIn(t, { answers: (n) => (n === 1 ? undefined : 404), status: "completed", onMessage: () => {} });
  const run = joined(t, stand, { postMs: 400 });
  await shows(run, ENDED_NOTICE);
  say(run, "go on");
  await shows(run, "the server did not answer", 25_000);
  run.term.type("\r");
  await until(() => stand.seen.messages.length === 2, "sent again");
  assert.equal(stand.seen.messages[1].key, stand.seen.messages[0].key);
  run.term.type("\x04");
  assert.equal(await within(run.code), 0, run.err());
  assert.match(run.err(), /^agentrun pi: the run may still have taken your last message: read it before you send it again\.$/m);
  assert.doesNotMatch(run.err(), /was not sent/);
});

test("a turn over before the terminal is back: the message and its answer are drawn, an answer that reads as the last one too", { timeout: 60_000 }, async (t) => {
  const stand = await standIn(t, { answers: (n) => (n === 1 ? undefined : 404), status: "completed" });
  stand.run.result = { final_answer: "All done." };
  const run = joined(t, stand);
  await shows(run, ENDED_NOTICE);
  say(run, "my words here");
  await until(async () => /my words here .*All done\./.test(await onOneLine(run)), "the message, then its answer", 25_000);
  assert.equal((await onOneLine(run)).split("my words here").length - 1, 1);
});

test("a question read while the connection is still open: the foot waits for the answer, and one Enter sends it", { timeout: 60_000 }, async (t) => {
  let asked = false;
  const stand = await standIn(t, {
    answers: () => (asked ? 404 : undefined),
    history: withMessages,
    onMessage: (_entry, { json, run }) => {
      run.status = "running";
      delete run.pending;
      asked = false;
      return json(202, { message_id: "m-1", status: "queued" });
    },
  });
  const run = joined(t, stand);
  await drawn(run);
  asked = true;
  Object.assign(stand.run, { status: "input_required", pending: PORT });
  await shows(run, "Which port?", 20_000);
  await shows(run, "waiting for your answer", 20_000);
  assert.match(await run.term.screen(), /waiting for your answer/);
  say(run, "8080");
  await until(() => stand.seen.messages.length === 1, "the answer");
  assert.deepEqual(stand.seen.messages[0].body, { content: "8080", question_asked_at: PORT.asked_at });
});

test("left on a question or on an ended run: stderr says which", { timeout: 60_000 }, async (t) => {
  for (const [status, pending, words, said] of [
    ["input_required", PORT, "Which port?", /run run-7 waits for you in the console, and goes on once it has your answer/],
    [STOPPED.status, STOPPED.pending, STOPPED_NOTICE, /run run-7 ended \(stopped\): its pi session with it\n {2}To go on with it: agentrun pi --run run-7/],
    ["completed", undefined, ENDED_NOTICE, /run run-7 ended \(completed\): its pi session with it\n {2}To go on with it: agentrun pi --run run-7/],
  ]) {
    const stand = await standIn(t, { answers: (n) => (n === 1 ? undefined : 404), status, pending });
    const run = joined(t, stand);
    await shows(run, words);
    assert.equal(run.over(), false, run.err());
    run.term.type("\x04");
    assert.equal(await within(run.code), 0, run.err());
    assert.match(run.err(), said);
    assert.doesNotMatch(run.err(), /holds a short while|keeps its conversation/);
  }
});

test("a lost answer, sent again and refused with 429: the next send keeps the key, as the refusal says nothing of the first", { timeout: 60_000 }, async (t) => {
  const stand = await standIn(t, {
    answers: (n) => (n === 1 || stand.seen.messages.length > 2 ? undefined : 404),
    status: "completed",
    onMessage: (_entry, { req, json, run, seen }) => {
      if (seen.messages.length === 1) return void req.socket.destroy();
      if (seen.messages.length === 2) return json(429, { error: { code: "rate_limited", message: "Too many requests." } });
      run.status = "running";
      return json(202, { message_id: "m-1", status: "queued" });
    },
  });
  const run = joined(t, stand);
  await shows(run, ENDED_NOTICE);
  say(run, "go on");
  await shows(run, "the server did not answer");
  run.term.type("\r");
  await shows(run, "Too many requests.");
  run.term.type("\r");
  await until(() => stand.seen.messages.length === 3, "the third POST");
  assert.equal(new Set(stand.seen.messages.map((m) => m.key)).size, 1, "one key");
});

const later = (retry_after_ms, message = "The server is busy.") => ({ error: { code: "unavailable", message, retryable: true, retry_after_ms } });
const GOES_IN = "It goes in by itself in about 1 s. Keep this terminal open until then.";
/** A completed run whose POSTs are answered by `refusals` ([status, body]) in turn, then taken; its history holds what
 *  was taken. */
async function endedRun(t, refusals) {
  const taken = [];
  const stand = await standIn(t, {
    answers: (n) => (n === 1 || taken.length ? undefined : 404),
    status: "completed",
    history: () => ({ ...HISTORY, history: [...HISTORY.history, ...taken.map((content, i) => ({ role: "user", content, timestamp: i + 2 }))] }),
    onMessage: (entry, { json, run }) => {
      const next = refusals.shift();
      if (next) return json(...next);
      taken.push(entry.body.content);
      run.status = "running";
      return json(202, { message_id: "m-1", status: "queued" });
    },
  });
  const run = joined(t, stand);
  await shows(run, ENDED_NOTICE);
  return { stand, run };
}

test("a message the server can't take yet is kept: its words and the wait said, then sent once more under the same key", { timeout: 60_000 }, async (t) => {
  const { stand, run } = await endedRun(t, [[503, later(200)]]);
  say(run, "go on");
  await shows(run, `The server is busy. ${GOES_IN}`);
  await until(() => run.over() || stand.seen.messages.length === 2, "sent once more");
  assert.deepEqual(stand.seen.messages[1], stand.seen.messages[0], "the same words and key");
  await drawn(run);
  await sleep(300);
  const screen = await onOneLine(run);
  assert.equal(screen.split("go on").length - 1, 1, screen);
  assert.doesNotMatch(screen, /may have your message/);
});

test("a lost answer, lost again, then history without the message: the lost-answer line is shown once", { timeout: 60_000 }, async (t) => {
  const stand = await standIn(t, {
    answers: (n) => (n === 1 || stand.run.status === "running" ? undefined : 404),
    status: "completed",
    onMessage: (_entry, { req }) => void req.socket.destroy(),
  });
  const run = joined(t, stand);
  await shows(run, ENDED_NOTICE);
  say(run, "go on");
  await shows(run, "send the same words again");
  run.term.type("\r");
  await until(async () => stand.seen.messages.length === 2 && (await onOneLine(run)).split("send the same words again").length - 1 === 2, "second lost-answer notice");
  assert.equal(stand.seen.messages[1].key, stand.seen.messages[0].key, "one key");
  stand.run.status = "running";
  await drawn(run);
  const screen = await onOneLine(run);
  assert.equal(screen.split("send the same words again").length - 1, 1, screen);
});

test("a lost answer, not yet for a short wait, then taken: three POSTs under one key, and the lost-answer line is gone", { timeout: 60_000 }, async (t) => {
  const stand = await standIn(t, {
    answers: (n) => (n === 1 || stand.run.status === "running" ? undefined : 404),
    status: "completed",
    history: withMessages,
    onMessage: (_entry, { req, json, run, seen }) => {
      if (seen.messages.length === 1) return void req.socket.destroy();
      if (seen.messages.length === 2) return json(503, later(200));
      run.status = "running";
      return json(202, { message_id: "m-1", status: "queued" });
    },
  });
  const run = joined(t, stand);
  await shows(run, ENDED_NOTICE);
  say(run, "go on");
  await shows(run, "send the same words again");
  run.term.type("\r");
  await shows(run, `The server is busy. ${GOES_IN}`);
  await until(() => run.over() || stand.seen.messages.length === 3, "third POST");
  await drawn(run);
  assert.equal(stand.seen.messages.length, 3, "three POSTs");
  assert.equal(new Set(stand.seen.messages.map((m) => m.key)).size, 1, "one key");
  const screen = await onOneLine(run);
  assert.doesNotMatch(screen, /may have your message/, screen);
  assert.doesNotMatch(screen, /send the same words again/, screen);
});

test("a refusal is still said, once, under a history that comes without the message having gone in", { timeout: 60_000 }, async (t) => {
  const stand = await standIn(t, {
    answers: (n) => (n === 1 || stand.run.status === "running" ? undefined : 404),
    status: "completed",
    onMessage: (_entry, { json }) => json(402, { error: { code: "payment_required", message: "Out of credits." } }),
  });
  const run = joined(t, stand);
  await shows(run, ENDED_NOTICE);
  say(run, "go on");
  await shows(run, "Out of credits.");
  // Another person's message starts the run again.
  stand.run.status = "running";
  await drawn(run);
  const screen = await onOneLine(run);
  assert.equal(screen.split("Out of credits.").length - 1, 1, screen);
  assert.match(screen, /go on/, "its words are still in the editor");
});

test("a message refused again after its wait is not sent a third time: the server's words, the text in the editor", { timeout: 60_000 }, async (t) => {
  for (const second of [[503, later(200, "Still busy.")], [500, { error: { code: "internal", message: "Still busy." } }]]) {
    const { stand, run } = await endedRun(t, [[503, later(200)], second]);
    say(run, "go on");
    await shows(run, "agentrun: Still busy.");
    await sleep(600);
    assert.equal(stand.seen.messages.length, 2);
    assert.match(await run.term.screen(), /go on/);
    assert.doesNotMatch(await onOneLine(run), /Still busy\. It goes in|may have your message/);
  }
});

test("a fault keeps its words and a wait past 10 minutes is not waited for: one POST each, the text in the editor", { timeout: 60_000 }, async (t) => {
  for (const [refusal, words] of [
    [[503, { error: { code: "unavailable", message: "The server is busy." } }], "may have your message"],
    [[429, later(20 * 60_000, "Come back later.")], "agentrun: Come back later."],
    [[503, later(20 * 60_000, "Come back later.")], "agentrun: Come back later."],
  ]) {
    const { stand, run } = await endedRun(t, [refusal]);
    say(run, "go on");
    await shows(run, words);
    await sleep(300);
    assert.equal(stand.seen.messages.length, 1);
    assert.match(await run.term.screen(), /go on/);
    assert.doesNotMatch(await onOneLine(run), /goes in by itself/);
  }
});

test("a second message typed while one is kept stays in the editor; left during the wait, nothing more is sent and the last line says so", { timeout: 60_000 }, async (t) => {
  const { stand, run } = await endedRun(t, [[503, later(3_000)]]);
  say(run, "go on");
  await shows(run, "It goes in by itself in about 3 s.");
  say(run, "and then this");
  await shows(run, "your message before this one goes in first");
  assert.match(await run.term.screen(), /and then this/);
  run.term.type("\x04");
  // Ctrl+D leaves an editor with text in it alone, as pi's does.
  run.term.type("\x03");
  run.term.type("\x04");
  assert.equal(await within(run.code), 0, run.err());
  await sleep(3_300);
  assert.equal(stand.seen.messages.length, 1);
  assert.equal(run.err().trimEnd().split("\n").at(-1), "agentrun pi: your last message was not sent: the run was not ready.", run.err());
});

test("left while words whose first answer was lost are kept: the run may have them, and they are never said not sent", { timeout: 60_000 }, async (t) => {
  // Sent again from the ended notice, and sent again once back on the run.
  await Promise.all(["ended", "running"].map(async (after) => {
    const stand = await standIn(t, {
      answers: () => (stand.run.status === "completed" ? 404 : undefined),
      onMessage: (_entry, { req, json, run, seen }) => {
        if (seen.messages.length > 1) return json(503, later(3_000));
        run.status = after === "ended" ? "completed" : "running";
        req.socket.destroy();
      },
    });
    const run = joined(t, stand);
    await drawn(run);
    stand.run.status = "completed";
    await shows(run, ENDED_NOTICE);
    say(run, "go on");
    if (after === "ended") await shows(run, "the server did not answer");
    else await until(async () => stand.seen.messages.length === 1 && !(await onOneLine(run)).includes(ENDED_NOTICE), "back on the run");
    await sleep(300);
    run.term.type("\r");
    await shows(run, "It goes in by itself in about 3 s.");
    run.term.type("\x04");
    assert.equal(await within(run.code), 0, run.err());
    assert.equal(run.err().trimEnd().split("\n").at(-1), "agentrun pi: the run may still have taken your last message: read it before you send it again.", `${after}: ${run.err()}`);
    assert.doesNotMatch(run.err(), /was not sent/, after);
  }));
});

/** Spawn `agentrun pi` as its own process so signals reach it as a person's do. */
const PI_CHILD = `
import { runLocal } from ${JSON.stringify(new URL("../lib/cli.mjs", import.meta.url).href)};
import { PI } from ${JSON.stringify(new URL("../lib/pi.mjs", import.meta.url).href)};
import { inertPlain } from ${JSON.stringify(new URL("../lib/run-line.mjs", import.meta.url).href)};
const entry = { ...PI, loadTui: async () => ({ inertPlain, parkOf: () => undefined, runPiTui: () => { throw new Error("unexpected TUI"); } }) };
const io = { stdin: { isTTY: true }, stdout: { isTTY: true, write: (s) => process.stdout.write(s) }, stderr: process.stderr };
process.exit(await runLocal(entry, process.argv.slice(1), process.env, io));
`;
function piProcess(t, base, { extraEnv = {}, detached = false } = {}) {
  const { dir, env } = scratch("pi-create-stop");
  const child = spawn(process.execPath, ["--input-type=module", "-e", PI_CHILD, "pi", "--agent", "box", "--base-url", base], { env: { ...env, AGENTRUN_API_KEY: TOKEN, ...extraEnv }, cwd: dir, stdio: ["pipe", "pipe", "pipe"], detached });
  t.after(() => child.kill("SIGKILL"));
  const job = { child, err: "", out: "", closed: once(child, "close") };
  child.stderr.on("data", (chunk) => (job.err += chunk));
  child.stdout.on("data", (chunk) => (job.out += chunk));
  return job;
}

test("stopped while its run is made (SIGINT, SIGTERM): the late run is cancelled once, it exits as signalled, and no TUI starts", { timeout: 60_000 }, async (t) => {
  for (const [signal, group] of [["SIGTERM", false], ["SIGINT", true]]) {
    let release;
    const { seen, base } = await standIn(t, {
      agents: { box: SANDBOX },
      onCreate: (_entry, { json }) => void (release = () => json(201, { run_id: "run-7", status: "queued" })),
    });
    const job = piProcess(t, base, { detached: group });
    await until(() => seen.creates.length === 1 && release !== undefined, `${signal}: create in flight`);
    if (group) process.kill(-job.child.pid, signal);
    else job.child.kill(signal);
    await sleep(80);
    release();
    const [code] = await job.closed;
    assert.equal(code, 128 + osConstants.signals[signal], `${signal}: ${job.err}`);
    assert.equal(seen.cancels, 1, `${signal}: one cancel`);
    assert.equal(seen.upgrades.length, 0, `${signal}: no TUI started`);
    assert.match(job.err, /run run-7: cancellation requested, as its terminal never attached/);
  }
});

test("stopped while its run is made: SIGHUP is silent, a 402 or existing run is not cancelled, a silent server prints the list line, and a second signal ends at once", { timeout: 60_000 }, async (t) => {
  // SIGHUP: one cancel, nothing printed.
  {
    let release;
    const { seen, base } = await standIn(t, {
      agents: { box: SANDBOX },
      onCreate: (_entry, { json }) => void (release = () => json(201, { run_id: "run-7", status: "queued" })),
    });
    const job = piProcess(t, base);
    await until(() => seen.creates.length === 1 && release !== undefined, "SIGHUP: create in flight");
    await until(() => job.err.length > 0, "the creation notice");
    const before = job.err;
    assert.equal(before, "agentrun pi: creating a run\n");
    job.child.kill("SIGHUP");
    await sleep(80);
    release();
    const [code] = await job.closed;
    assert.equal(code, 128 + osConstants.signals.SIGHUP, job.err);
    assert.equal(seen.cancels, 1, "SIGHUP: one cancel");
    assert.equal(job.err, before, "SIGHUP: nothing more printed on stderr");
    assert.equal(job.out, "", "SIGHUP: nothing printed on stdout");
    assert.equal(seen.upgrades.length, 0, "SIGHUP: no TUI started");
  }

  // Refused with 402 while stopped: no cancel, exit as signalled.
  {
    let release;
    const { seen, base } = await standIn(t, {
      agents: { box: SANDBOX },
      onCreate: (_entry, { json }) => void (release = () => json(402, { error: { code: "insufficient_credits", message: "out of credits" } })),
    });
    const job = piProcess(t, base);
    await until(() => seen.creates.length === 1 && release !== undefined, "402: create in flight");
    job.child.kill("SIGTERM");
    await sleep(80);
    release();
    const [code] = await job.closed;
    assert.equal(code, 128 + osConstants.signals.SIGTERM, job.err);
    assert.equal(seen.cancels, 0, "402: no cancel");
  }

  // Never answered (shortened bound): one line saying a run may have been started and how to list runs, exit as signalled.
  {
    const { seen, base } = await standIn(t, {
      agents: { box: SANDBOX },
      onCreate: () => {},
    });
    const job = piProcess(t, base, { extraEnv: { AGENTRUN_CANCEL_MS: "400" } });
    await until(() => seen.creates.length === 1, "unanswered: create in flight");
    job.child.kill("SIGTERM");
    const [code] = await job.closed;
    assert.equal(code, 128 + osConstants.signals.SIGTERM, job.err);
    assert.equal(seen.cancels, 0, "unanswered: no cancel");
    assert.match(job.err, /^agentrun pi: a run may have been started .*: check with agentrun runs list --agent box\b/m);
  }

  // Second signal meanwhile: ends at once.
  {
    const { seen, base } = await standIn(t, {
      agents: { box: SANDBOX },
      onCreate: () => {},
    });
    const job = piProcess(t, base);
    await until(() => seen.creates.length === 1, "second signal: create in flight");
    job.child.kill("SIGTERM");
    await sleep(80);
    const secondAt = Date.now();
    job.child.kill("SIGTERM");
    const [code, sig] = await job.closed;
    assert.ok(Date.now() - secondAt < 2_000, `ended ${Date.now() - secondAt} ms after second signal`);
    assert.ok(sig === "SIGTERM" || code === 128 + osConstants.signals.SIGTERM, `code=${code} sig=${sig}`);
    assert.equal(seen.cancels, 0, "second signal: no cancel");
  }

  // existing: true: not this command's run, so never cancelled.
  {
    let release;
    const { seen, base } = await standIn(t, {
      agents: { box: SANDBOX },
      onCreate: (_entry, { json }) => void (release = () => json(200, { run_id: "run-7", status: "running", existing: true })),
    });
    const job = piProcess(t, base);
    await until(() => seen.creates.length === 1 && release !== undefined, "existing: create in flight");
    job.child.kill("SIGTERM");
    await sleep(80);
    release();
    const [code] = await job.closed;
    assert.equal(code, 128 + osConstants.signals.SIGTERM, job.err);
    assert.equal(seen.cancels, 0, "existing: no cancel");
    assert.equal(seen.upgrades.length, 0, "existing: no TUI started");
  }
});

test("stopped while its run is made: a lost connection or 500 prints the list line, silent on SIGHUP", { timeout: 60_000 }, async (t) => {
  for (const [label, finish, signal, expected] of [
    ["drop", ({ req }) => req.socket.destroy(), "SIGTERM", /^agentrun pi: a run may have been started \(the connection was lost\): check with agentrun runs list --agent box\b/m],
    ["500", ({ json }) => json(500, { error: { code: "internal_error", message: "Internal Server Error" } }), "SIGTERM", /^agentrun pi: a run may have been started \(Internal Server Error\): check with agentrun runs list --agent box\b/m],
    ["drop-sighup", ({ req }) => req.socket.destroy(), "SIGHUP", null],
  ]) {
    let release;
    const { seen, base } = await standIn(t, {
      agents: { box: SANDBOX },
      onCreate: (_entry, ctx) => void (release = () => finish(ctx)),
    });
    const job = piProcess(t, base);
    await until(() => seen.creates.length === 1 && release !== undefined, `${label}: create in flight`);
    await until(() => job.err.length > 0, "the creation notice");
    const before = job.err;
    assert.equal(before, "agentrun pi: creating a run\n");
    job.child.kill(signal);
    await sleep(80);
    release();
    const [code] = await job.closed;
    assert.equal(code, 128 + osConstants.signals[signal], `${label}: ${job.err}`);
    assert.equal(seen.cancels, 0, `${label}: no cancel`);
    if (expected) assert.match(job.err, expected, `${label}: ${job.err}`);
    else assert.equal(job.err, before, `${label}: silent on SIGHUP`);
  }
});

for (const cap of [2.5, null]) test(`starting a run announces it before creation and shows only the returned cap (${cap})`, async (t) => {
  let release;
  const stand = await standIn(t, {
    hosted: true,
    onCreate: (_entry, { json }) => void (release = () => json(202, { run_id: "run-7", status: "queued", cost: { cap_usd: cap } })),
  });
  const run = pi(t, ["--base-url", stand.base]);
  await until(() => release, "the start request");
  const before = run.err();
  release();
  await drawn(run);
  run.term.type("\x04");
  assert.equal(await within(run.code), 0, run.err());
  const line = run.err().split("\n").find((text) => text.startsWith("agentrun pi: run "));
  assert.equal(line, cap ? "agentrun pi: run run-7, spend cap $2.50 (use --max-cost-usd to set a different cap)" : "agentrun pi: run run-7");
  assert.match(before, /^agentrun pi: creating a run\n/m);
});

test("continuing a completed run shows its computer starting in the footer until attached", async (t) => {
  let ready = false;
  const stand = await standIn(t, {
    answers: (n) => n === 1 || ready ? undefined : 404,
    status: "completed",
    onMessage: (_entry, { json, run }) => {
      run.status = "queued";
      run.claim = { runner: "runner-1", epoch: 1, until: "2030-01-01T00:00:00.000Z" };
      run.computer = { kind: "sandbox", provider: "docker", state: "starting" };
      return json(202, { message_id: "m-1", status: "queued" });
    },
  });
  const run = pi(t, ["--run", "run-7", "--base-url", stand.base]);
  await until(async () => (await run.term.screen()).replace(/\s+/g, " ").includes(ENDED_NOTICE), "the ended notice");
  run.term.type("continue");
  run.term.type("\r");
  await until(() => stand.seen.messages.length && stand.seen.upgrades.length >= 4, "the session wait");
  const screen = await run.term.screen();
  ready = true;
  await drawn(run);
  run.term.type("\x04");
  assert.equal(await within(run.code), 0, run.err());
  assert.match(screen, /starting the computer \(\d+ s\)/);
  assert.doesNotMatch(screen, /reconnecting/i);
  assert.equal(stand.seen.messages.length, 1);
});

const row = (seq, kind, fields = {}) => ({ id: `0:${seq}`, seq, kind, agent_label: null, summary: null, text: null, tool_name: null, ...fields });
const said = (seq, text) => row(seq, "user_message", { text });
const answered = (seq, text) => row(seq, "final_answer", { text });
const ROWS = [
  said(1, "set up the server"),
  row(2, "tool_use", { tool_name: "bash", summary: "Ran npm start" }),
  answered(3, "It needs a port."),
  said(4, "pick a sensible one"),
];
/** One page of the whole timeline. */
const pageOf = (rows, fields = {}) => (_after, { json }) => json(200, { reset: true, rows, drop: [], next_after: 9, has_more: false, ...fields });
const UNREAD = "the conversation before this question was not read";
const CUT = "older parts of this conversation are left out";
const UP = "\x1b[A";
/** What the editor holds: the lines between its two borders. */
const inEditor = async (run) => (await run.term.screen()).split(/^─+.*$/m).at(-2)?.trim();
const recalls = async (run, words) => {
  run.term.type(UP);
  await until(async () => (await inEditor(run)) === words, `up arrow gives ${words}: ${await run.term.screen()}`, 5_000);
};
/** A run that asks a question and has no session until it is answered. */
const askingRun = (t, options = {}) => {
  const stand = standIn(t, {
    answers: () => (stand.ready ? undefined : 404),
    status: "input_required",
    pending: PORT,
    onMessage: (_entry, { json, run }) => {
      stand.ready = true;
      run.status = "running";
      delete run.pending;
      return json(202, { message_id: "m-1", status: "queued" });
    },
    ...options,
  });
  return stand.then((made) => Object.assign(stand, made));
};

test("--run on a pending question with no session draws the talk from the timeline and the question below; the answer goes in once, and the history then stands once", { timeout: 60_000 }, async (t) => {
  const texts = ["set up the server", "It needs a port.", "pick a sensible one"];
  const stand = await askingRun(t, {
    timeline: pageOf([...ROWS, row(5, "text_block", { text: "a sub-agent's words", agent_label: "Sub-agent: x" })]),
    history: (_n, seen) => ({
      ...HISTORY,
      history: [{ role: "user", content: texts[0] }, { role: "assistant", content: [{ type: "text", text: texts[1] }] }, { role: "user", content: texts[2] }, ...seen.messages.map((m) => ({ role: "user", content: m.body.content }))],
    }),
  });
  const run = joined(t, stand);
  await shows(run, "Which port?");
  const screen = await onOneLine(run);
  const places = ["set up the server", "Ran npm start", "It needs a port.", "pick a sensible one", "Which port?"].map((words) => screen.indexOf(words));
  assert.deepEqual(places, [...places].sort((a, b) => a - b), screen);
  assert.ok(places[0] >= 0, screen);
  assert.doesNotMatch(screen, /a sub-agent's words|left out|was not read/);
  assert.deepEqual(stand.seen.wakes.filter(Boolean), [], "the look wakes nothing");
  assert.deepEqual(stand.seen.messages, [], "no turn started");

  say(run, "8080");
  await until(async () => stand.seen.messages.length === 1 && stand.seen.upgrades.length >= 2 && !(await onOneLine(run)).includes("Which port?"), "the history in place of the talk");
  const after = await onOneLine(run);
  for (const words of [...texts, "8080"]) assert.equal(after.split(words).length - 1, 1, `${words}: ${after}`);
  assert.doesNotMatch(after, /Ran npm start/, "what was drawn is replaced");
  assert.equal(stand.seen.messages.length, 1);
  await recalls(run, "8080");
  await recalls(run, "pick a sensible one");
});

test("the talk of a long timeline is its newest rows, read page by page, with one line that older parts are left out; a control sequence in a row is not drawn as one", { timeout: 60_000 }, async (t) => {
  const many = Array.from({ length: 501 }, (_, i) => row(i, "tool_use", { tool_name: "bash", summary: `step ${i}` }));
  const stand = await askingRun(t, {
    timeline: (after, { json }) => json(200, after === 0
      ? { reset: true, rows: [said(-1, "the oldest words"), ...many.slice(0, 250)], drop: [], next_after: 5, has_more: true }
      : { reset: false, rows: [...many.slice(250), answered(600, "red \u001b]0;pwned\u0007\u001b[2Jalert")], drop: [], next_after: 9, has_more: false }),
  });
  const run = joined(t, stand);
  await shows(run, "Which port?");
  const screen = await onOneLine(run);
  assert.match(screen, /red \]0;pwned\[2Jalert/);
  assert.match(screen, /step 500/);
  assert.doesNotMatch(screen, /the oldest words|step 0 /);
  assert.equal(screen.split(CUT).length - 1, 1, screen);
});

test("a timeline that answers an error or never answers: the question is there with one line that the talk was not read, and can be answered", { timeout: 60_000 }, async (t) => {
  for (const timeline of [(_after, { json }) => json(500, { error: { code: "internal", message: "no" } }), () => {}]) {
    const stand = await askingRun(t, { timeline });
    const run = joined(t, stand, { watchMs: 1_500 });
    await shows(run, "Which port?");
    assert.equal((await onOneLine(run)).split(UNREAD).length - 1, 1, await onOneLine(run));
    say(run, "8080");
    await until(() => stand.seen.messages.length === 1, "the answer");
    assert.equal(stand.seen.messages[0].body.content, "8080");
  }
});

/** Every dial answered after `ms`, the first too (standIn's `dialMs` slows only the ones after it). */
const slowDial = (ms) => () => sleep(ms);

test("a run with a pending question and a session shows its history, then the question, however soon the run's read comes; no timeline line is drawn", { timeout: 60_000 }, async (t) => {
  // The TUI's dial is slow: the run's read says question long before the history comes.
  const stand = await standIn(t, { status: "input_required", pending: PORT, answers: slowDial(800), timeline: pageOf(ROWS) });
  const run = joined(t, stand, { watchMs: 5_000 });
  await shows(run, "Which port?");
  const screen = await onOneLine(run);
  assert.ok(screen.indexOf("hello from the history") >= 0 && screen.indexOf("hello from the history") < screen.indexOf("Which port?"), screen);
  assert.doesNotMatch(screen, /set up the server|was not read/);
  assert.match(screen, /waiting for your answer/);
});

test("up arrow gives the person's messages newest first, what was typed here newer than them, and a history drawn again adds none twice", { timeout: 60_000 }, async (t) => {
  const stand = await standIn(t, {
    history: () => ({ ...HISTORY, history: [{ role: "user", content: "first words" }, { role: "assistant", content: [{ type: "text", text: "ok" }] }, { role: "user", content: "second words" }] }),
  });
  const run = joined(t, stand);
  await shows(run, "second words");
  say(run, "/help");
  await shows(run, "Esc stops the turn.");
  const before = stand.seen.upgrades.length;
  for (const socket of stand.sockets) socket.destroy();
  await until(async () => stand.seen.upgrades.length > before && !(await onOneLine(run)).includes("Esc stops the turn."), "the history drawn again");
  await recalls(run, "/help");
  await recalls(run, "second words");
  await recalls(run, "first words");
  run.term.type(UP);
  await sleep(200);
  assert.equal(await inEditor(run), "first words", "nothing twice");
});

test("a line sent before the question shows goes back to the editor, and one line says it was not sent in place of the promise to send it", { timeout: 60_000 }, async (t) => {
  const NOT_SENT = "agentrun: your message was not sent: the run asks you something first. It is back in the editor.";
  // With no session the timeline is slow to answer; with one the dial is slow to open.
  const slow = (after, answer) => void setTimeout(() => pageOf(ROWS)(after, answer), 1_500);
  for (const stand of [await askingRun(t, { timeline: slow }), await standIn(t, { status: "input_required", pending: PORT, answers: slowDial(1_500) })]) {
    const run = joined(t, stand, { watchMs: 5_000 });
    await shows(run, "pi on AgentRun");
    say(run, "too soon");
    await shows(run, "Attaching: your message is sent once the run is there.");
    await shows(run, "Which port?");
    const screen = await onOneLine(run);
    assert.equal(screen.split(NOT_SENT).length - 1, 1, screen);
    assert.doesNotMatch(screen, /is sent once/, screen);
    assert.equal(await inEditor(run), "too soon");
    assert.deepEqual([stand.seen.messages, stand.seen.ws], [[], []], "nothing sent");
  }
});

test("leaving with a stop waiting for reconnect names the command to stop the run", { timeout: 60_000 }, async (t) => {
  const stand = await standIn(t, {
    history: () => ({ ...HISTORY, open: true }),
    answers: (n) => (n <= 2 ? undefined : 503),
    closeWith: { code: 1006, reason: "" },
    closeOnce: true,
  });
  const run = joined(t, stand);
  await drawn(run);
  await until(() => stand.seen.upgrades.length >= 3, "the reconnect dial");
  run.term.type("\x1b");
  await sleep(150);
  run.term.type("\x04");
  assert.equal(await within(run.code), 0, run.err());
  assert.match(run.err(), /stop was not sent.*agentrun runs stop run-7/);
  assert.ok(run.err().includes(`agentrun runs stop run-7 --base-url ${stand.base}\n`), run.err());
});

for (const exit of ["quit", "quit at once", "ended", "ended at once", "close 1000"]) test(`a stop without an answer on exit: ${exit}`, { timeout: 60_000 }, async (t) => {
  const stand = await standIn(t, {
    history: () => ({ ...HISTORY, open: true }),
    answers: (n) => (n <= 2 ? undefined : 503),
  });
  const run = joined(t, stand, { watchMs: 100 });
  await drawn(run);
  run.term.type("\x1b");
  await until(() => stand.seen.ws.length === 1, "stop sent");
  const socket = [...stand.sockets].at(-1);
  if (exit === "close 1000") socket.end(frame(8, Buffer.concat([Buffer.from([0x03, 0xe8]), Buffer.from("the run ended")])));
  else {
    if (!exit.endsWith("at once")) {
      socket.destroy();
      await until(async () => (await run.term.screen()).includes("The stop is sent once the run is back."), "waiting to retry");
    }
    if (exit.startsWith("ended")) stand.run.status = "cancelled";
    else run.term.type("\x04");
  }
  assert.equal(await within(run.code), 0, run.err());
  assert.doesNotMatch(run.err(), /the stop was not sent/);
  if (exit.startsWith("quit")) {
    assert.match(run.err(), /the run may not have got your stop/);
    assert.ok(run.err().includes(`agentrun runs stop run-7 --base-url ${stand.base}\n`), run.err());
  } else {
    assert.match(run.err(), /run run-7 ended/);
    assert.doesNotMatch(run.err(), /may not have got your stop|agentrun runs stop/);
  }
});
