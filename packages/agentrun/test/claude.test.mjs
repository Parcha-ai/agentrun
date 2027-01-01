// `agentrun claude`: one regular run on the claude-agent harness, and a stand-in for the pinned Claude Code TUI launched
// as claude-shim.mjs's claudeLaunch says, the shim attached to the run's socket on this CLI's token. Against a stand-in
// server (the agent's read, the run's create, read and cancel, and the attach route's WebSocket). Then the pin: the
// platform package fetched from a stand-in registry and checked, the cache, the PATH rule, and the harness's own pin.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { constants as osConstants, homedir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { describe, test } from "node:test";
import { attachOf, CLAUDE_INTEGRITY, CLAUDE_SDK_VERSION, CLAUDE_VERSION, claudeToRun, pinnedClaude } from "../lib/claude.mjs";
import { CLI_USER_AGENT } from "../lib/own.mjs";
import { PinError, cacheOf } from "../lib/pin.mjs";
import { stranger } from "../../serve/test/fixtures/stranger.mjs";
import { terminalEnds } from "./pane-support.mjs";
import { cli, refusedPort, scratch } from "./support.mjs";

const TOKEN = "cli-test-token-0123456789";
const BIN = new URL("../bin/agentrun.mjs", import.meta.url).pathname;
const until = async (check, ms = 30_000) => {
  for (const end = Date.now() + ms; !check(); await sleep(50)) if (Date.now() > end) throw new Error("timed out");
};
const quiet = { stderr: { write: () => true } };
const times = (text, words) => text.split(words).length - 1;

/** A claude that says its version (2.1.358, or what a `<itself>.version` file says) and writes, beside itself, the names
 *  of the env it was given for that (`<itself>.ran`); or writes what
 *  it was launched with (SAW, once its signal handlers are in place), writes in its temp folder as the TUI does
 *  ($TMPDIR/claude-<uid>), stays FAKE_STAY_MS (FAKE_LEAVES: having left its session at once), and on SIGTERM or SIGHUP
 *  prints the resume hint Claude Code prints and writes there again a moment before it exits. With FAKE_SENDS too,
 *  FAKE_LEAVES leaves once the message is sent, and FAKE_AGAIN types it once more first, once the first send is answered. FAKE_WRITES: a file of that name written into its working folder first. */
const FAKE_CLAUDE = `#!/usr/bin/env node
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync, writeSync } from "node:fs";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { connect as connectTls } from "node:tls";
const args = process.argv.slice(2);
if (args[0] === "--version") {
  writeFileSync(process.argv[1] + ".ran", JSON.stringify(Object.keys(process.env)));
  const other = process.argv[1] + ".version";
  console.log((existsSync(other) ? readFileSync(other, "utf8") : "2.1.358") + " (Claude Code)");
  process.exit(0);
}
// Its signal handlers first: SAW, written after them, says it is ready. FAKE_HANG: it takes no SIGTERM (a TUI that hangs).
if (process.env.FAKE_HANG) process.on("SIGTERM", () => {});
else for (const signal of ["SIGTERM", "SIGHUP"]) process.on(signal, () => (writeSync(1, "Resume this session with:\\nclaude --cloud " + args[1] + "\\n"), setTimeout(() => (mkdirSync(tmpdir() + "/claude-" + process.getuid(), { recursive: true }), writeFileSync(tmpdir() + "/claude-" + process.getuid() + "/at-exit", "x"), process.exit(0)), 300)));
mkdirSync(tmpdir() + "/claude-" + process.getuid(), { recursive: true });
writeFileSync(tmpdir() + "/claude-" + process.getuid() + "/telemetry", "x");
if (process.env.FAKE_WRITES) writeFileSync(process.env.FAKE_WRITES, "the talk\\n");
writeFileSync(process.env.SAW, JSON.stringify({ args, self: process.argv[1], cwd: process.cwd(), env: process.env, pid: process.pid }));
setTimeout(() => process.exit(0), Number(process.env.FAKE_STAY_MS || 0));
// Left as the TUI leaves a session: said to the shim through the proxy, and the program goes on (to its agents screen).
const leave = () => ask("POST", "/client/presence", '{"client_id":"c","clear":true}');
if (process.env.FAKE_LEAVES && !process.env.FAKE_SENDS) leave();
// FAKE_READS: the session's events read as the TUI reads them, again and again, the last answer kept in that file.
// Each answer is written beside it and renamed onto it, so a look from another process always finds a whole answer.
if (process.env.FAKE_READS) setInterval(() => ask("GET", "/events?limit=500&sort_order=desc", "", (text) => text && (writeFileSync(process.env.FAKE_READS + ".next", text), renameSync(process.env.FAKE_READS + ".next", process.env.FAKE_READS))), 500);
// FAKE_SENDS: a message typed, under the id typed-1, once the TUI is up; the file it names is written then.
// FAKE_SENDS_AFTER: only once the session's events hold these words. FAKE_SAID: the shim's answer to it, kept there.
const sent = () => setTimeout(() => (writeFileSync(process.env.FAKE_SENDS, "x"), process.env.FAKE_LEAVES && leave()), 500);
const typedNow = (again) => {
  const once = process.env.FAKE_AGAIN && !again;
  ask("POST", "/events", JSON.stringify({ events: [{ payload: { type: "user", uuid: again ? "typed-2" : "typed-1", message: { role: "user", content: "fix the tests" } } }] }), (text) => (once && (typedNow(true)), process.env.FAKE_SAID && (writeFileSync(process.env.FAKE_SAID + ".next", text), renameSync(process.env.FAKE_SAID + ".next", process.env.FAKE_SAID))));
  if (!once) sent();
};
// FAKE_PICKS: the answers given to each of Claude Code's own pickers the shim opens.
if (process.env.FAKE_PICKS) {
  const picked = new Set();
  setInterval(() => {
    const ids = existsSync(process.env.FAKE_READS) ? [...readFileSync(process.env.FAKE_READS, "utf8").matchAll(/"request_id":"([^"]+)","request":\{"subtype":"can_use_tool"/g)] : [];
    for (const [, id] of ids) if (!picked.has(id) && picked.add(id)) ask("POST", "/events", JSON.stringify({ events: [{ payload: { type: "control_response", response: { subtype: "success", request_id: id, response: { behavior: "allow", updatedInput: { answers: JSON.parse(process.env.FAKE_PICKS) } } } } }] }), () => {});
  }, 100);
}
const after = process.env.FAKE_SENDS_AFTER;
if (process.env.FAKE_SENDS && !after) setTimeout(() => typedNow(), 500);
else if (process.env.FAKE_SENDS) {
  const look = setInterval(() => existsSync(process.env.FAKE_READS) && readFileSync(process.env.FAKE_READS, "utf8").includes(after) && (clearInterval(look), typedNow()), 100);
}
function ask(method, path, body, answered = () => {}) {
  const proxy = new URL(process.env.HTTPS_PROXY);
  const socket = connect(Number(proxy.port), "127.0.0.1", () => socket.write("CONNECT api.anthropic.com:443 HTTP/1.1\\r\\nProxy-Authorization: Basic " + Buffer.from(proxy.username + ":" + proxy.password).toString("base64") + "\\r\\n\\r\\n"));
  socket.on("error", () => {});
  socket.once("data", () => {
    let text = "";
    const tls = connectTls({ socket, servername: "api.anthropic.com", ca: readFileSync(process.env.NODE_EXTRA_CA_CERTS) }, () => tls.write(method + " /v1/code/sessions/" + args[1] + path + " HTTP/1.1\\r\\nHost: api.anthropic.com\\r\\nConnection: close\\r\\nContent-Length: " + body.length + "\\r\\n\\r\\n" + body));
    tls.on("error", () => {}).on("data", (chunk) => (text += chunk)).on("end", () => answered(text));
  });
}
`;

const fakeClaude = (dir, name = "claude") => {
  writeFileSync(join(dir, name), FAKE_CLAUDE);
  chmodSync(join(dir, name), 0o755);
  return join(dir, name);
};

/** The rows that spend their time on the command's own clocks (its reads of the run, its dials, the waits a server names),
 *  each with a server, a folder and programs of its own: run beside each other at the file's end, by their `place`. The rows
 *  that send a signal while the command starts, draw on a terminal or hold a time to a second or two run one at a time. */
const WAITING = [];
const waiting = (place, ...row) => void WAITING.push({ place, row });

/** A server's WebSocket frame, unmasked. */
const frame = (op, payload) => {
  const body = Buffer.from(payload);
  const head = body.length < 126 ? Buffer.from([0x80 | op, body.length]) : Buffer.from([0x80 | op, 126, body.length >> 8, body.length & 0xff]);
  return Buffer.concat([head, body]);
};
const HISTORY = { history: [{ type: "user", uuid: "u-1", message: { role: "user", content: "hello" } }], open: false };

/** The server, which ends its side of a socket the client ended, as a server does (`stall`: it is quiet there too). Agents by id (`agents`, each a definition); the run run-7, `first` its status (or read), its reads answered `runAnswers` in
 *  turn first (a status each) or, with `stall`, never; the attach route answers 101 and the history, or `refused`
 *  ({ status, body }), or `answers` in turn (a status each, then 101); `historyWith101`: the 101 and the history in one
 *  write; `closeWith` ({ code, reason, afterMs, once }) closes each socket, once the file `once` names exists when it
 *  names one, `endsWith` the status the run reads once it did, or its read, whose attach route then answers 404;
 *  `staleReads` the reads after it still answered as before (an end written just after the close). */
async function standIn(t, { agents = { coder: { harness: "claude-agent" } }, first = "queued", refused, answers = [], closeWith, endsWith, runAnswers = [], stall = false, historyAfterMs = 0, historyCutMs, historyWith101 = false, cancelAfterMs = 0, unansweredAfter, messageAnswers = [], cloud, onCreate, history: conversation = HISTORY, timeline = () => ({ rows: [], has_more: false, next_after: 0 }), ackWith } = {}) {
  const seen = { requests: [], reads: [], creates: [], upgrades: [], cancels: 0, stalled: [], puts: [], messages: [] };
  let status = first;
  let stale = [];
  const sockets = new Set();
  const server = createServer(async (req, res) => {
    if (stranger(req, res)) return;
    let body = "";
    for await (const chunk of req) body += chunk;
    seen.requests.push(`${req.method} ${req.url}`);
    if (req.headers.authorization !== `Bearer ${TOKEN}`) return res.writeHead(401).end();
    const json = (code, value) => res.writeHead(code, { "content-type": "application/json" }).end(JSON.stringify(value));
    // `cloud`: AgentRun cloud, whose one agent `cloud.own` is the caller's; its saves kept in `seen.puts`.
    if (cloud && req.method === "GET" && req.url === "/v2/capabilities") return json(200, { hosted: true, models: { route_prefix: "gateway" } });
    if (cloud && req.method === "GET" && req.url === "/v2/caller") return json(200, { workspace: { id: "team-1" } });
    if (cloud && req.method === "GET" && req.url.startsWith("/v2/agents?")) return json(200, { agents: req.url.includes("archived") ? [] : [{ agent_id: cloud.own, definition: agents[cloud.own] }], next_cursor: null });
    if (cloud && req.method === "PUT") return (agents[cloud.own] = JSON.parse(body).definition), seen.puts.push(agents[cloud.own].model), json(200, { agent_id: cloud.own, definition: agents[cloud.own] });
    if (req.method === "GET" && req.url.startsWith("/v2/agents?")) return json(200, { agents: Object.entries(agents).map(([id, definition]) => ({ agent_id: id, definition })), next_cursor: null });
    if (req.method === "POST" && req.url === "/v2/agents") {
      const { definition } = JSON.parse(body);
      agents[definition.id] = definition;
      return json(201, { agent_id: definition.id, definition });
    }
    const agent = /^\/v2\/agents\/([^/]+)(\/runs)?$/.exec(req.url);
    if (agent && !Object.hasOwn(agents, agent[1])) return json(404, { error: { code: "not_found", message: `no agent ${agent[1]}` } });
    if (agent && req.method === "GET" && !agent[2]) return json(200, { agent_id: agent[1], definition: agents[agent[1]], home_etag: '"rev-1"' });
    if (agent && req.method === "POST") {
      const entry = { agent: agent[1], body: JSON.parse(body) };
      seen.creates.push(entry);
      if (onCreate) return onCreate(entry, { req, res, json, seen });
      return json(201, { run_id: "run-7", status: "queued" });
    }
    if (req.method === "GET" && req.url === "/v2/runs/run-7" && stall) return seen.stalled.push(res);
    if (req.method === "GET" && req.url === "/v2/runs/run-7") seen.reads.push(Date.now());
    if (req.method === "GET" && req.url === "/v2/runs/run-7" && runAnswers.length) {
      const { status: code, headers = {} } = typeof runAnswers[0] === "number" ? { status: runAnswers.shift() } : runAnswers.shift();
      return res.writeHead(code, { "content-type": "application/json", ...headers }).end(JSON.stringify({ error: { code: code === 429 ? "rate_limited" : "internal", message: "stand-in" } }));
    }
    const read = req.method === "GET" && req.url === "/v2/runs/run-7" && (stale.shift() ?? status);
    if (read) return json(200, { run_id: "run-7", ...(typeof read === "string" ? { status: read } : read) });
    if (req.method === "GET" && req.url.startsWith("/v2/runs/run-7/timeline?")) return json(200, timeline(Number(new URL(req.url, "http://127.0.0.1").searchParams.get("after"))));
    // A message sent without a session: kept in `seen.messages`, answered by `messageAnswers` in turn ({ status, message }), else taken.
    if (req.method === "POST" && req.url === "/v2/runs/run-7/messages") {
      seen.messages.push({ key: req.headers["idempotency-key"], ...JSON.parse(body) });
      const no = messageAnswers.shift();
      // `lost`: no answer at all.
      if (no?.lost) return void req.socket.destroy();
      // `then`: the run's read from this answer on, parked there: no session to attach to.
      if (no?.then) (status = no.then), (refused = { status: 404 });
      return no && no.status ? json(no.status, { error: { code: "refused", message: no.message, ...no.error } }) : json(202, { message_id: "message-1", run_id: "run-7" });
    }
    // `cancelAfterMs`: a cancel answered that late (seen.cancelAnswered, when).
    if (req.method === "POST" && req.url === "/v2/runs/run-7/cancel") return (seen.cancels += 1), void setTimeout(() => ((seen.cancelAnswered = Date.now()), json(202, { already_terminal: false })), cancelAfterMs);
    res.writeHead(404).end();
  });
  server.on("upgrade", (req, socket) => {
    seen.upgrades.push({ url: req.url, authorization: req.headers.authorization, agent: req.headers["user-agent"] });
    sockets.add(socket);
    socket.on("error", () => {}).on("end", () => stall || socket.end()).on("data", (chunk) => {
      // `ackWith`: a terminal's turn (a masked text frame under 64 KiB) is answered with this error.
      if (!ackWith || (chunk[0] & 0x0f) !== 1) return;
      const at = (chunk[1] & 127) === 126 ? 4 : 2;
      const mask = chunk.subarray(at, at + 4);
      const { ack } = JSON.parse(Buffer.from(chunk.subarray(at + 4).map((byte, n) => byte ^ mask[n % 4])).toString("utf8"));
      if (ack) socket.write(frame(1, JSON.stringify({ ack, error: ackWith })));
    });
    // `unansweredAfter`: every upgrade past that many left unanswered (a server that took the wait's dial, then stalls).
    if (unansweredAfter !== undefined && seen.upgrades.length > unansweredAfter) return;
    const refusal = refused ?? (answers.length ? { status: answers.shift() } : undefined);
    if (refusal) return socket.end(`HTTP/1.1 ${refusal.status} No\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(refusal.body ?? "")}\r\n\r\n${refusal.body ?? ""}`);
    const accept = createHash("sha1").update(`${req.headers["sec-websocket-key"]}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest("base64");
    const history = frame(1, JSON.stringify(conversation));
    const head = Buffer.from(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
    socket.write(historyWith101 ? Buffer.concat([head, history]) : head);
    // `historyAfterMs`: the history sent that late (a run slow to read its conversation). `historyCutMs`: in two parts, each that late.
    if (historyCutMs) [history.subarray(0, 20), history.subarray(20)].forEach((part, n) => setTimeout(() => socket.writable && socket.write(part), (n + 1) * historyCutMs));
    else if (!historyWith101) setTimeout(() => socket.writable && socket.write(history), historyAfterMs);
    if (closeWith) setTimeout(async () => {
      while (closeWith.once !== undefined && !existsSync(closeWith.once) && socket.writable) await sleep(20);
      if (!socket.writable) return;
      if (endsWith && status !== endsWith) (stale = Array(closeWith.staleReads ?? 0).fill(status)), (status = endsWith);
      if (typeof endsWith === "object") refused = { status: 404 };
      socket.end(frame(8, Buffer.concat([Buffer.from([closeWith.code >> 8, closeWith.code & 0xff]), Buffer.from(closeWith.reason)])));
    }, closeWith.afterMs);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => (sockets.forEach((socket) => socket.destroy()), seen.stalled.forEach((res) => res.destroy()), server.closeAllConnections(), server.close()));
  return { seen, base: `http://127.0.0.1:${server.address().port}/v2`, turn: (next) => void (status = next), send: (message) => sockets.forEach((socket) => socket.writable && socket.write(frame(1, JSON.stringify({ message })))) };
}

/** The processes whose command line names a file in `dir`: a row's command and its stand-in claude. */
const programsIn = (dir) => execFileSync("ps", ["-A", "-ww", "-o", "pid=,args="], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 }).split("\n").filter((line) => line.includes(`${dir}/`)).map((line) => Number.parseInt(line, 10));

/** A scratch HOME with a temp folder of its own (TMPDIR), the stand-in claude, and what it saw once it ran. No program of
 *  it outlives the row, however the row ends. */
function setUp(t, name) {
  const { dir, env } = scratch(name);
  t.after(async () => {
    for (let left; (left = programsIn(dir)).length; await sleep(20)) for (const pid of left) {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        // Gone by itself meanwhile.
      }
    }
  });
  for (const key of ["CLAUDE_BIN", "AGENTRUN_CLAUDE_AGENT", "CLAUDE_CONFIG_DIR", "ANTHROPIC_MODEL", "ANTHROPIC_DEFAULT_MODEL"]) delete env[key];
  mkdirSync(join(dir, "tmp"));
  return { dir, claude: fakeClaude(dir), env: { ...env, TMPDIR: join(dir, "tmp"), AGENTRUN_API_KEY: TOKEN, SAW: join(dir, "saw.json") }, saw: () => JSON.parse(readFileSync(join(dir, "saw.json"), "utf8")) };
}

test("agentrun claude --agent: a regular run, its socket opened on the CLI's token, the TUI launched as claudeLaunch says with no AgentRun token or Anthropic key, and its folders gone after", { timeout: 60_000 }, async (t) => {
  const { dir, claude, env, saw } = setUp(t, "claude");
  const { seen, base } = await standIn(t);
  const out = await cli({ ...env, ANTHROPIC_API_KEY: "fake", CLAUDE_CODE_OAUTH_TOKEN: "fake" }, ["claude", "--agent", "coder", "--base-url", base, "--claude", claude, "--max-cost-usd", "2"], { cwd: dir });
  assert.equal(out.code, 0, out.err);
  assert.deepEqual(seen.creates, [{ agent: "coder", body: { input: { content: "" }, max_cost_usd: 2 } }], "a regular run: no pane, its first turn the TUI's first message");
  assert.ok(seen.upgrades.length >= 2, "the wait for the session, then the shim's socket");
  for (const upgrade of seen.upgrades) assert.deepEqual(upgrade, { url: "/v2/runs/run-7/attach/claude", authorization: `Bearer ${TOKEN}`, agent: CLI_USER_AGENT });
  const tui = saw();
  assert.deepEqual(tui.args, ["--cloud", "session_run_7"]);
  assert.deepEqual([tui.env.AGENTRUN_API_KEY, tui.env.ANTHROPIC_API_KEY], [undefined, undefined]);
  assert.match(tui.env.CLAUDE_CODE_OAUTH_TOKEN, /^sk-ant-oat01-agentrun-/, "the dummy login, never the person's");
  assert.ok(!Object.values(tui.env).some((value) => value.includes(TOKEN) || value === "fake"), "no AgentRun token or Anthropic key anywhere in its env");
  assert.equal(new URL(tui.env.HTTPS_PROXY).hostname, "127.0.0.1");
  assert.equal(tui.env.NODE_EXTRA_CA_CERTS, `${tui.cwd.slice(0, -"/work".length)}/ca.pem`, "the shim's CA, in claudeLaunch's folder");
  assert.equal(existsSync(join(dir, ".config", "agentrun")), false, "nothing under the person's config folder");
  assert.ok(tui.cwd.startsWith(join(dir, "tmp", "agentrun-claude-")) && tui.cwd.endsWith("/work"), tui.cwd);
  assert.ok(tui.env.TMPDIR.startsWith(join(dir, "tmp", "agentrun-claude-")), "the TUI's own files in the launch folder");
  assert.deepEqual(readdirSync(join(dir, "tmp")), [], "the launch folder removed, the TUI's files with it");
  assert.match(out.err, /^agentrun claude: run run-7$/m);
  assert.ok(out.err.includes(`agentrun claude: run run-7 keeps its conversation, so you can continue with agentrun claude --run run-7 --base-url ${base}\n`), out.err);
  assert.ok(out.err.includes("\n  A command still running in the background goes on for up to 60 minutes, then stops. To stop it now: agentrun runs stop run-7 --base-url " + base + "\n"), out.err);
  assert.ok(!`${out.out}${out.err}`.includes(TOKEN));
  assert.doesNotMatch(out.err, /saved in this folder/i, "nothing saved, nothing said of it");

  const again = await cli(env, ["claude", "--run", "run-7", "--base-url", base, "--claude", claude], { cwd: dir });
  assert.equal(again.code, 0, again.err);
  assert.equal(seen.creates.length, 1, "--run starts nothing");
});

test("the TUI is launched on the run's effort, for a new run and for --run, by one read of the run; the person's own never, and a read refused or unanswered still opens it", { timeout: 60_000 }, async (t) => {
  const { dir, claude, env, saw } = setUp(t, "claude-effort");
  // `answers: [404]`: no session at the first dial, so the wait reads the run, and that read is the one used.
  const start = async (options, ...flags) => {
    const { seen, base } = await standIn(t, options);
    const out = await cli({ ...env, CLAUDE_CODE_EFFORT_LEVEL: "max" }, ["claude", ...flags, "--base-url", base, "--claude", claude], { cwd: dir });
    assert.equal(out.code, 0, out.err);
    return [saw().env.CLAUDE_CODE_EFFORT_LEVEL, seen.reads.length];
  };
  const low = { status: "queued", effort: "low" };
  for (const flags of [["--agent", "coder"], ["--run", "run-7"]]) {
    assert.deepEqual(await start({ first: low }, ...flags), ["low", 1], flags[0]);
    assert.deepEqual(await start({ first: low, answers: [404] }, ...flags), ["low", 1], `${flags[0]}, after a wait`);
    assert.deepEqual(await start({}, ...flags), [undefined, 1], `${flags[0]}, a run with no effort`);
    assert.deepEqual(await start({ first: low, runAnswers: [403] }, ...flags), [undefined, 1], `${flags[0]}, the read refused`);
  }
  assert.equal((await start({ first: low, stall: true }, "--run", "run-7"))[0], undefined, "a read never answered");
});

test("--task with --run is the run's next message, sent once before the TUI opens on the run's effort; a blank one is none", { timeout: 60_000 }, async (t) => {
  const { dir, claude, env, saw } = setUp(t, "claude-task-run");
  for (const [task, sent] of [["Fix it", ["Fix it"]], ["  ", []]]) {
    const { seen, base } = await standIn(t, { first: { status: "queued", effort: "low" } });
    const out = await cli(env, ["claude", "--run", "run-7", "--base-url", base, "--claude", claude, "--task", task], { cwd: dir });
    assert.equal(out.code, 0, out.err);
    assert.deepEqual([seen.creates, seen.messages.map(({ content }) => content), saw().env.CLAUDE_CODE_EFFORT_LEVEL], [[], sent, "low"]);
  }
});

test("a plain start on AgentRun cloud is on the model a plain claude would start on: ANTHROPIC_MODEL, else the user settings' model, its [1m] mark off", { timeout: 60_000 }, async (t) => {
  const { ownModel } = await import("../lib/claude.mjs");
  const { ownAgentId, ownInstructions } = await import("../lib/pane.mjs");
  const { dir, claude, env, saw } = setUp(t, "claude-model");
  const own = ownAgentId("claude", "team-1", TOKEN);
  const { seen, base } = await standIn(t, { cloud: { own }, agents: { [own]: { name: "claude", harness: "claude-agent", instructions: ownInstructions("claude", "Claude Code") }, coder: { harness: "claude-agent", model: "gateway/claude-y-1" }, plain: { harness: "claude-agent" } } });
  mkdirSync(join(dir, ".claude"));
  writeFileSync(join(dir, ".claude", "settings.json"), JSON.stringify({ model: "claude-x-1[1m]" }));
  // Each with the model the TUI is launched on: the run's, so its header names it before any reply.
  const start = async (more, ...flags) => {
    const out = await cli({ ...env, ...more }, ["claude", ...flags, "--base-url", base, "--claude", claude], { cwd: dir });
    assert.equal(out.code, 0, out.err);
    return saw().env.ANTHROPIC_MODEL;
  };
  assert.deepEqual([await start({}), await start({}), await start({ ANTHROPIC_MODEL: "claude-x-2" })], ["claude-x-1[1m]", "claude-x-1[1m]", "claude-x-2[1m]"]);
  assert.deepEqual(seen.puts, ["gateway/claude-x-1", "gateway/claude-x-2"], "the second start had nothing to save");
  assert.equal(seen.creates.length, 3);
  assert.deepEqual([await start({}, "--agent", "coder"), await start({}, "--agent", "plain"), await start({}, "--run", "run-7")], ["claude-y-1[1m]", undefined, undefined], "an agent the person names: its own model, and none said where none is known");
  const at = (settings) => (writeFileSync(join(dir, "settings.json"), settings), ownModel({ CLAUDE_CONFIG_DIR: dir }));
  assert.deepEqual([at('{"model":"opus[1m]"}'), at('{"model":"default"}'), at('{"model":7}'), at("{}"), at("null"), at("not json"), ownModel({ CLAUDE_CONFIG_DIR: join(dir, "none") })], ["opus", undefined, undefined, undefined, undefined, undefined, undefined]);
  const byDefault = (settings, more) => (writeFileSync(join(dir, "settings.json"), settings), ownModel({ CLAUDE_CONFIG_DIR: dir, ANTHROPIC_DEFAULT_MODEL: "claude-x-3[1m]", ...more }));
  assert.deepEqual([byDefault("{}"), byDefault('{"model":"default"}'), byDefault("not json"), byDefault('{"model":"opus"}'), byDefault("{}", { ANTHROPIC_MODEL: "claude-x-2" })], ["claude-x-3", "claude-x-3", "claude-x-3", "opus", "claude-x-2"], "ANTHROPIC_DEFAULT_MODEL names what no setting, or default, means");
  assert.deepEqual([byDefault('{"model":"opus","env":{"ANTHROPIC_MODEL":"claude-x-4"}}', { ANTHROPIC_MODEL: "claude-x-2" }), byDefault('{"env":{"ANTHROPIC_DEFAULT_MODEL":"claude-x-5"}}'), byDefault('{"model":"opus","env":7}')], ["claude-x-4", "claude-x-5", "opus"], "the settings' env goes over the shell's");
});

/** setUp with a start folder of its own, and `agentrun claude` run there, its program writing talk.txt. */
function exporting(t, name) {
  const set = setUp(t, name);
  const start = join(set.dir, "start");
  mkdirSync(start);
  const run = (base, args = ["--agent", "coder"], more = {}) => cli({ ...set.env, FAKE_WRITES: "talk.txt", ...more }, ["claude", ...args, "--base-url", base, "--claude", set.claude], { cwd: start });
  return { ...set, start, run };
}

test("a file the program wrote into its working folder is in the folder the person started in, and the words name it at each end: left, run ended, connection closed", { timeout: 60_000 }, async (t) => {
  for (const [name, options, args, code] of [
    ["left", {}, undefined, 0],
    ["ended", { closeWith: { code: 1000, reason: "the run ended", afterMs: 300 }, endsWith: "cancelled" }, undefined, 0],
    ["closed", { closeWith: { code: 1009, reason: "", afterMs: 300 } }, ["--run", "run-7"], 1],
  ]) {
    const { dir, start, run, env, saw } = exporting(t, `claude-export-${name}`);
    // Closed from outside, the program stays till then, having written its file before it says it is up.
    const { base } = await standIn(t, options.closeWith ? { ...options, closeWith: { ...options.closeWith, once: env.SAW } } : options);
    const out = await run(base, args, options.closeWith ? { FAKE_STAY_MS: "30000" } : {});
    assert.equal(out.code, code, out.err);
    assert.equal(readFileSync(join(start, "talk.txt"), "utf8"), "the talk\n", name);
    assert.deepEqual(readdirSync(start), ["talk.txt"], name);
    assert.ok(out.err.endsWith("\n  Saved in this folder: talk.txt\n"), out.err);
    assert.ok(saw().cwd !== start && !existsSync(saw().cwd), "the program's folder is its own, and gone");
    assert.deepEqual(readdirSync(join(dir, "tmp")), [], name);
  }
});

test("a file of the person's is never written over: the saved one takes the next name", { timeout: 60_000 }, async (t) => {
  const { start, run } = exporting(t, "claude-export-taken");
  const { base } = await standIn(t);
  writeFileSync(join(start, "talk.txt"), "mine\n");
  const out = await run(base);
  assert.equal(out.code, 0, out.err);
  assert.equal(readFileSync(join(start, "talk.txt"), "utf8"), "mine\n");
  assert.equal(readFileSync(join(start, "talk-2.txt"), "utf8"), "the talk\n");
  assert.match(out.err, /^ {2}Saved in this folder: talk-2\.txt$/m);
});

test("a start folder that takes no writes: the launch folder stays, and the words say where the file is", { timeout: 60_000, skip: (process.getuid?.() === 0 || process.platform === "win32") && "needs a folder this user cannot write" }, async (t) => {
  const { start, run, saw } = exporting(t, "claude-export-readonly");
  const { base } = await standIn(t);
  chmodSync(start, 0o500);
  t.after(() => chmodSync(start, 0o700));
  const out = await run(base);
  assert.equal(out.code, 0, out.err);
  const kept = join(saw().cwd, "talk.txt");
  assert.ok(out.err.endsWith(`\n  Not saved in this folder, still at: ${kept}\n`), out.err);
  assert.equal(readFileSync(kept, "utf8"), "the talk\n");
  assert.doesNotMatch(out.err, /Saved in this folder:/);
});

test("left while its program goes on (Claude Code's own agents screen, whose sessions no run has): the TUI is ended, and the CLI says how to come back", { timeout: 60_000 }, async (t) => {
  const { dir, claude, env, saw } = setUp(t, "claude-left");
  const { base } = await standIn(t);
  const at = Date.now();
  const out = await cli({ ...env, FAKE_LEAVES: "1", FAKE_STAY_MS: "50000" }, ["claude", "--agent", "coder", "--base-url", base, "--claude", claude], { cwd: dir });
  assert.equal(out.code, 0, out.err);
  assert.ok(Date.now() - at < 30_000, "not waited out");
  assert.throws(() => process.kill(saw().pid, 0), "the program is gone");
  assert.match(out.err, /keeps its conversation, so you can continue with agentrun claude --run run-7/);
  assert.doesNotMatch(out.out + out.err, /claude --cloud/, "no way back that cannot reach the run");
});

test("left on a terminal: its modes are put back, and the CLI's lines start on a cleared row of their own", { timeout: 60_000, skip: process.platform !== "linux" && "util-linux script" }, async (t) => {
  const { dir, claude, env } = setUp(t, "claude-left-terminal");
  const { base } = await standIn(t);
  const command = [process.execPath, BIN, "claude", "--agent", "coder", "--base-url", base, "--claude", claude].map((word) => `'${word}'`).join(" ");
  const job = spawn("script", ["-qec", command, "/dev/null"], { cwd: dir, env: { ...env, FAKE_LEAVES: "1", FAKE_STAY_MS: "50000" }, stdio: ["pipe", "pipe", "inherit"] });
  t.after(() => job.kill("SIGKILL"));
  let shown = "";
  job.stdout.on("data", (chunk) => (shown += chunk));
  const [code] = await once(job, "close");
  assert.equal(code, 0, shown);
  assert.match(shown, /\x1b7\x1b\[<u\x1b\[\?1049l[^\n]*\x1b\[>4m\x1b\[\?2031l\x1b\[\?1016l\x1b\[\?7h\x1b\]0;\x07\r*\n\x1b\[Jagentrun claude: run run-7 keeps its conversation/);
  assert.doesNotMatch(shown, /claude --cloud/);
});

test("in a GitHub checkout on a server of one's own, the TUI is launched on the model of the repo's agent, one bound to it or one made now, with no read of the agent for it", { timeout: 60_000 }, async (t) => {
  const { dir, claude, env, saw } = setUp(t, "claude-repo-model");
  execFileSync("git", ["init", "-q", dir], { env, stdio: "ignore" });
  execFileSync("git", ["-C", dir, "remote", "add", "origin", "https://github.com/acme/widget.git"], { env, stdio: "ignore" });
  const start = async (agents) => {
    const { seen, base } = await standIn(t, { agents });
    const out = await cli(env, ["claude", "--base-url", base, "--claude", claude], { cwd: dir });
    assert.equal(out.code, 0, out.err);
    assert.deepEqual(seen.creates.map((create) => [create.agent, create.body.repo]), [["widget", "acme/widget"]]);
    assert.ok(!seen.requests.includes("GET /v2/agents/widget"), "its model comes from the list or from its making");
    return saw().env.ANTHROPIC_MODEL;
  };
  const bound = { harness: "claude-agent", repo: "acme/widget", checkout: "repository" };
  assert.deepEqual([await start({ widget: { ...bound, model: "gateway/claude-y-2" } }), await start({ widget: bound })], ["claude-y-2[1m]", undefined], "bound");
  assert.equal(await start({ widget: { ...bound, model: "anthropic/claude-opus-5.5" } }), "claude-opus-5-5[1m]", "by Claude Code's own id: a dotted one it reads as Opus 5");
  assert.deepEqual([await start({ claude: { harness: "claude-agent", model: "gateway/claude-y-3" } }), await start({})], ["claude-y-3[1m]", undefined], "made now, on the default agent's model");
});

test("agentrun claude refuses flags before any request, and an agent on another harness before any run; one on claude-agent needs no sandbox", { timeout: 60_000 }, async (t) => {
  const { dir, claude, env, saw } = setUp(t, "claude-flags");
  const { seen, base } = await standIn(t, { agents: { coder: { harness: "codex", computer: { kind: "sandbox" } }, plain: { harness: "claude-agent", computer: { kind: "none" } }, claude: { harness: "claude-agent" }, mine: { harness: "claude-agent" } } });
  const run = (args, extra = {}) => cli({ ...env, ...extra }, ["claude", ...args, "--base-url", base, "--claude", claude], { cwd: dir });
  for (const args of [["--agent", "a", "--run", "b"], ["--run", "bad id"], ["--agent", ".x"], ["--agent", "coder", "--max-cost-usd", "0"], ["--agent", "coder", "--effort", "high"], ["--agent", "coder", "--pane", "x"]]) {
    const refused = await run(args);
    assert.equal(refused.code, 2, `${args.join(" ")}: ${refused.err}`);
  }
  // A Claude Code that cannot run is said before any request: no run is started for it.
  const nowhere = await cli(env, ["claude", "--agent", "plain", "--base-url", base, "--claude", join(dir, "no-claude")], { cwd: dir });
  assert.equal(nowhere.code, 1, nowhere.err);
  assert.match(nowhere.err, /agentrun claude: --claude \S+no-claude: no program there this user may run/);
  writeFileSync(join(dir, "not-runnable"), "#!/bin/sh\n");
  const stuck = await cli({ ...env, CLAUDE_BIN: join(dir, "not-runnable") }, ["claude", "--agent", "plain", "--base-url", base], { cwd: dir });
  assert.equal(stuck.code, 1, stuck.err);
  assert.match(stuck.err, /agentrun claude: CLAUDE_BIN \S+not-runnable: no program there this user may run/);
  assert.deepEqual(seen.requests, [], "a refused flag, or a Claude Code that cannot run, asks nothing");
  const other = await run(["--agent", "coder"]);
  assert.equal(other.code, 2, other.err);
  assert.match(other.err, /agentrun claude: agent coder runs the codex harness, and a Claude Code TUI attaches only to a run on the claude-agent harness, so no run was started\. Name an agent on the claude-agent harness with --agent AGENT_ID\./);
  assert.deepEqual(seen.creates, []);
  assert.equal((await run(["--agent", "plain"])).code, 0);
  // No --agent outside a checkout: the agent claude, else AGENTRUN_CLAUDE_AGENT's.
  assert.equal((await run([])).code, 0);
  assert.equal((await run([], { AGENTRUN_CLAUDE_AGENT: "mine" })).code, 0);
  assert.deepEqual(seen.creates.map((create) => create.agent), ["plain", "claude", "mine"]);
  assert.deepEqual(saw().args, ["--cloud", "session_run_7"]);
});

test("a refused attach says the server's words: the run this command started is cancelled, a --run one never is", { timeout: 60_000 }, async (t) => {
  const { dir, claude, env } = setUp(t, "claude-refused");
  const refused = { status: 403, body: JSON.stringify({ error: { code: "forbidden", message: "This run's terminal belongs to someone else." } }) };
  const { seen, base } = await standIn(t, { refused });
  const made = await cli(env, ["claude", "--agent", "coder", "--base-url", base, "--claude", claude], { cwd: dir });
  assert.equal(made.code, 1, made.err);
  assert.match(made.err, /This run's terminal belongs to someone else\./);
  assert.match(made.err, /run run-7: cancellation requested, as its terminal was refused/);
  assert.equal(seen.cancels, 1);
  const named = await cli(env, ["claude", "--run", "run-7", "--base-url", base, "--claude", claude], { cwd: dir });
  assert.equal(named.code, 1, named.err);
  assert.match(named.err, /This run's terminal belongs to someone else\./);
  assert.equal(seen.cancels, 1, "a run named with --run is the person's own");
  assert.equal(existsSync(join(dir, "saw.json")), false, "no TUI started");

  // Any refusal of the route while the session comes up (a 409 here) ends the wait at once, in the server's words.
  const inUse = await standIn(t, { refused: { status: 409, body: JSON.stringify({ error: { code: "conflict", message: "This run's terminal is in use." } }) } });
  const began = Date.now();
  const conflict = await cli(env, ["claude", "--agent", "coder", "--base-url", inUse.base, "--claude", claude], { cwd: dir, timeout: 20_000 });
  assert.equal(conflict.code, 1, conflict.err);
  assert.match(conflict.err, /This run's terminal is in use\./);
  assert.ok(Date.now() - began < 10_000, "never waited out");
  assert.equal(inUse.seen.cancels, 1);
  // A 404 meanwhile is a session not up yet: waited for.
  const later = await standIn(t, { answers: [404, 404] });
  assert.equal((await cli(env, ["claude", "--agent", "coder", "--base-url", later.base, "--claude", claude], { cwd: dir })).code, 0);
  assert.equal(later.seen.cancels, 0);
});

test("a run this command started whose TUI never comes to it is cancelled, once, however the start failed", { timeout: 60_000 }, async (t) => {
  const { dir, claude, env } = setUp(t, "claude-start-failed");
  // The session not up yet, and the run's read failing: the wait ends, and the run goes.
  const { seen, base } = await standIn(t, { answers: [404], runAnswers: [500] });
  const out = await cli(env, ["claude", "--agent", "coder", "--base-url", base, "--claude", claude], { cwd: dir });
  assert.equal(out.code, 1, out.err);
  assert.match(out.err, /run run-7: cancellation requested, as its terminal never attached, so nothing more runs or bills\./);
  assert.equal(seen.cancels, 1);
  assert.equal(existsSync(join(dir, "saw.json")), false, "no TUI started");
  // One that waits at its cap before its session is up is left as it is: a raise goes on with it.
  const capped = await standIn(t, { answers: [404], first: { status: "input_required", pending: { kind: "budget", cap_usd: 1.06, suggested_cap_usd: 5 } } });
  const told = await cli(env, ["claude", "--agent", "coder", "--base-url", capped.base, "--claude", claude], { cwd: dir });
  assert.match(told.err, /Run run-7 is paused at its cap\. To go on: agentrun runs raise-cap run-7 --max-cost-usd 5/);
  assert.deepEqual([told.code, capped.seen.cancels], [1, 0], told.err);
});

test("a terminal that has no folder to write to starts no run, and a run whose program ends before it opened it is cancelled", { timeout: 60_000 }, async (t) => {
  const { dir, claude, env } = setUp(t, "claude-never-opened");
  const { seen, base } = await standIn(t);
  const start = (given, more = {}, which = ["--agent", "coder"]) => cli({ ...env, ...more }, ["claude", ...which, "--base-url", base, "--claude", given], { cwd: dir });
  // Under a file: no user can make a folder there.
  const nowhere = await start(claude, { TMPDIR: join(claude, "tmp") });
  assert.deepEqual([nowhere.code, seen.requests], [1, []], nowhere.err);
  assert.match(nowhere.err, /^agentrun claude: the terminal needs a folder it can write to, and \S+tmp is none \(ENOTDIR\): make room there, or name another with TMPDIR\n$/);
  const quits = join(dir, "quits");
  writeFileSync(quits, '#!/bin/sh\n[ "$1" = --version ] && echo "2.1.358 (Claude Code)" && exit\nexit 3\n');
  chmodSync(quits, 0o755);
  const own = await start(quits);
  assert.deepEqual([own.code, seen.creates.length, seen.cancels], [1, 1, 1], own.err);
  assert.match(own.err, /Claude Code ended before it opened the run \(exit code 3\): it draws on a terminal, so run this command in one\n.*run run-7: cancellation requested, as its terminal never started/);
  const joined = await start(quits, {}, ["--run", "run-7"]);
  assert.deepEqual([joined.code, seen.cancels], [1, 1], "a run named with --run is left as it is");
  assert.match(joined.err, /exit code 3.*\n {2}To attach again: agentrun claude --run run-7/);
  assert.deepEqual(readdirSync(join(dir, "tmp")), [], "no folder left");
});

test("a program that leaves with 130 before it opened the run took a Ctrl-C itself: the run is not cancelled", { timeout: 60_000 }, async (t) => {
  const { dir, env } = setUp(t, "claude-interrupted");
  const { seen, base } = await standIn(t);
  const quits = join(dir, "quits");
  writeFileSync(quits, '#!/bin/sh\n[ "$1" = --version ] && echo "2.1.358 (Claude Code)" && exit\nexit 130\n');
  chmodSync(quits, 0o755);
  const out = await cli(env, ["claude", "--agent", "coder", "--base-url", base, "--claude", quits], { cwd: dir });
  assert.deepEqual([out.code, seen.creates.length, seen.cancels], [1, 1, 0], out.err);
  assert.doesNotMatch(out.err, /ended before it opened the run|cancellation requested/);
});

/** `env` with a clock of the command's own, which `on(ms)` moves forward: its ten minutes pass in a row. */
function clock(dir, env) {
  const ahead = join(dir, "ahead");
  const preload = join(dir, "clock.mjs");
  writeFileSync(ahead, "0");
  writeFileSync(preload, `import { readFileSync } from "node:fs";\nconst real = Date.now;\nDate.now = () => real() + Number(readFileSync(${JSON.stringify(ahead)}, "utf8"));\n`);
  let moved = 0;
  return { env: { ...env, NODE_OPTIONS: `--import=${preload}` }, on: (ms) => writeFileSync(ahead, String((moved += ms))) };
}

/** `count` more reads of the run, the command's clock moved `ms` on before each. */
async function readOn(seen, time, ms, count = 1) {
  for (let n = 0; n < count; n++) {
    const from = seen.reads.length;
    time.on(ms);
    await until(() => seen.reads.length > from);
  }
}

test("a --run that asks a question before it has a session: the question and how to answer it are said once, and the terminal opens once it goes on", { timeout: 60_000 }, async (t) => {
  const { dir, claude, env, saw } = setUp(t, "claude-asks");
  // As long as the question is, the command that answers it is said whole.
  const question = `Which branch${" of the two".repeat(30)}?`;
  const answers = Array(10_000).fill(404);
  const { seen, base, turn } = await standIn(t, { answers, first: { status: "input_required", pending: { kind: "question", question: `\u001b[2J${question}\u200b` } } });
  const time = clock(dir, env);
  const running = cli(time.env, ["claude", "--run", "run-7", "--base-url", base, "--claude", claude], { cwd: dir });
  await until(() => seen.reads.length > 0);
  await readOn(seen, time, 10_000, 3);
  turn("working");
  await readOn(seen, time, 10_000);
  answers.length = 0;
  const out = await running;
  assert.equal(out.code, 0, out.err);
  const said = `agentrun claude: the run asks: [2J${question.slice(0, 297)} To answer: agentrun runs message run-7 --content TEXT --base-url ${base}\n`;
  assert.equal(times(out.err, said), 1, out.err);
  assert.equal(times(out.err, "the run asks"), 1, out.err);
  assert.ok(saw().args.length, "the TUI started");
});

test("a --run that waits for an approval before it has a session: said once, with the tool's name", { timeout: 60_000 }, async (t) => {
  const { dir, claude, env } = setUp(t, "claude-approval");
  const { seen, base, turn } = await standIn(t, { answers: Array(10_000).fill(404), first: { status: "input_required", pending: { kind: "approval", tool: "bash" } } });
  const time = clock(dir, env);
  const running = cli(time.env, ["claude", "--run", "run-7", "--base-url", base, "--claude", claude], { cwd: dir });
  await until(() => seen.reads.length > 0);
  await readOn(seen, time, 10_000, 3);
  turn("cancelled");
  time.on(10_000);
  const out = await running;
  assert.equal(out.code, 1, out.err);
  assert.equal(times(out.err, "agentrun claude: the run waits for your approval of bash in the console\n"), 1, out.err);
  assert.match(out.err, /Run run-7 has ended \(cancelled\)/);
});

test("the ten minutes don't run while the run waits for a person, and start anew once it goes on", { timeout: 60_000 }, async (t) => {
  const { dir, claude, env } = setUp(t, "claude-long-wait");
  const { seen, base, turn } = await standIn(t, { answers: Array(10_000).fill(404), first: { status: "input_required", pending: { kind: "question", question: "Which branch?" } } });
  const time = clock(dir, env);
  let ended = false;
  const running = cli(time.env, ["claude", "--run", "run-7", "--base-url", base, "--claude", claude], { cwd: dir }).finally(() => (ended = true));
  await until(() => seen.reads.length > 0);
  await readOn(seen, time, 11 * 60_000, 3);
  assert.equal(ended, false, "given up while it waits for a person");
  turn("working");
  await readOn(seen, time, 10_000);
  await readOn(seen, time, 9 * 60_000);
  assert.equal(ended, false, "nine minutes after it went on");
  time.on(2 * 60_000);
  const out = await running;
  assert.equal(out.code, 1, out.err);
  assert.match(out.err, /Run run-7's Claude Code session did not come up in 10 minutes \(is the pane experiment on for this server\?\)\./);
});

test("a server gone quiet never holds the shell once the TUI is gone: not a watching read, nor the wait's own closed socket", { timeout: 60_000 }, async (t) => {
  const { dir, claude, env } = setUp(t, "claude-stalled-read");
  // The history in the 101's own write: nothing comes after the wait's close, so its own bound alone ends that socket.
  const { seen, base } = await standIn(t, { stall: true, historyWith101: true });
  const began = Date.now();
  const out = await cli({ ...env, FAKE_STAY_MS: "6500" }, ["claude", "--agent", "coder", "--base-url", base, "--claude", claude], { cwd: dir, timeout: 30_000 });
  assert.equal(out.code, 0, out.err);
  assert.ok(seen.stalled.length >= 1, "a read was left unanswered");
  assert.ok(Date.now() - began < 12_000, `the command ended ${Date.now() - began} ms in, with its TUI at 6.5 s`);
});

test("the shim's attach: passing failures (a 5xx, no server) are tried again with a wait between; a 4xx throws at once in the server's words", { timeout: 60_000 }, async (t) => {
  const passing = await standIn(t, { answers: [503, 502] });
  const target = (base) => ({ base, token: TOKEN });
  const ws = await attachOf(target(passing.base), "/v2/runs/run-7/attach/claude", { backoffMs: 50 })();
  assert.equal(ws.readyState, 1);
  ws.close();
  assert.equal(passing.seen.upgrades.length, 3, "two passing failures, then the socket");

  // Told of bytes as they come, and of the message once it is whole.
  const slow = await standIn(t, { historyCutMs: 200 });
  const line = await attachOf(target(slow.base), "/v2/runs/run-7/attach/claude")();
  const told = [];
  for (const type of ["data", "message"]) line.addEventListener(type, () => told.push(type));
  await once(line, "message");
  line.close();
  assert.deepEqual(told, ["data", "data", "message"]);

  const gone = await standIn(t, { refused: { status: 404, body: JSON.stringify({ error: { code: "not_found", message: "Run run-7 has ended: start a new one." } }) } });
  await assert.rejects(attachOf(target(gone.base), "/v2/runs/run-7/attach/claude", { backoffMs: 50 })(), { status: 404, message: "Run run-7 has ended: start a new one." }, "the status goes with the words: a paused run is told by its 404");
  assert.equal(gone.seen.upgrades.length, 1, "one try");

  const port = await refusedPort(t);
  const started = Date.now();
  await assert.rejects(attachOf(target(`http://127.0.0.1:${port}/v2`), "/v2/runs/run-7/attach/claude", { tries: 3, backoffMs: 100 })(), /did not take the run's connection after 3 tries/);
  assert.ok(Date.now() - started >= 300, "waited 100 ms, then 200 ms");

  // Once attached, a network gone for longer than those tries is waited out: the TUI stays, and the run's work with it.
  const answers = [];
  const cut = await standIn(t, { answers });
  const attach = attachOf(target(cut.base), "/v2/runs/run-7/attach/claude", { tries: 2, backoffMs: 20 });
  (await attach()).close();
  answers.push(503, 502, 503, 504, 503);
  (await attach()).close();
  assert.equal(cut.seen.upgrades.length, 7, "one socket, five passing failures, then the socket again");

  // Its signal (the TUI exited) ends a try still out, and a wait between tries, at once.
  const silent = createServer();
  silent.on("upgrade", () => {});
  silent.listen(0, "127.0.0.1");
  await once(silent, "listening");
  t.after(() => (silent.closeAllConnections(), silent.close()));
  for (const [what, base, options] of [["a try the server never answers", `http://127.0.0.1:${silent.address().port}/v2`, {}], ["a wait between tries", `http://127.0.0.1:${port}/v2`, { backoffMs: 20_000 }]]) {
    const exited = new AbortController();
    setTimeout(() => exited.abort(), 300);
    const began = Date.now();
    await assert.rejects(attachOf(target(base), "/v2/runs/run-7/attach/claude", { ...options, signal: exited.signal })(), /the TUI has exited/, what);
    assert.ok(Date.now() - began < 2_000, `${what}: ended ${Date.now() - began} ms in`);
  }
});

waiting(8, "a paused run woken straight to its cap: the TUI stays and is told the cap and its raise, read from the run, never the refusal", { timeout: 60_000 }, async (t) => {
  const { dir, claude, env } = setUp(t, "claude-paused-cap");
  const paused = await standIn(t, { closeWith: { code: 1000, reason: "the run is paused", afterMs: 300, once: env.SAW }, endsWith: { status: "input_required", pending: { kind: "budget", cap_usd: 1.06, suggested_cap_usd: 5 } } });
  const reads = join(dir, "reads.txt");
  const said = () => (existsSync(reads) ? readFileSync(reads, "utf8") : "");
  const job = spawn(process.execPath, [BIN, "claude", "--run", "run-7", "--base-url", paused.base, "--claude", claude], { cwd: dir, env: { ...env, FAKE_READS: reads, FAKE_STAY_MS: "40000" }, stdio: "ignore" });
  const closed = once(job, "close");
  t.after(() => job.kill("SIGKILL"));
  await until(() => /the run is paused at its cap|refused|answered 404/.test(said()));
  assert.match(said(), /agentrun: the run is paused at its cap\. To go on: agentrun runs raise-cap run-7 --max-cost-usd 5 --base-url \S+, then send your message here/);
  assert.equal(job.exitCode, null, "the TUI stays");
  job.kill("SIGTERM");
  await closed;
});

waiting(5, "a message typed here that a stop withdrew: said in the TUI, once, while the run goes on and when the stop ended its session, which the TUI stays through; another's is never named", { timeout: 90_000 }, async (t) => {
  const reason = "the run was stopped before this message was taken, so it did not run: send it again";
  const refused_messages = ["typed-1", "typed-elsewhere"].map((message_id) => ({ message_id, reason, refused_at: "2026-01-01T00:00:00.000Z" }));
  const goesOn = async () => {
    const { dir, claude, env } = setUp(t, "claude-withdrawn");
    const { base, seen } = await standIn(t, { first: { status: "running", refused_messages } });
    const reads = join(dir, "reads.txt");
    const job = spawn(process.execPath, [BIN, "claude", "--run", "run-7", "--base-url", base, "--claude", claude], { cwd: dir, env: { ...env, FAKE_READS: reads, FAKE_SENDS: join(dir, "sent"), FAKE_STAY_MS: "60000" }, stdio: "ignore" });
    const closed = once(job, "close");
    t.after(() => job.kill("SIGKILL"));
    const said = () => (existsSync(reads) ? readFileSync(reads, "utf8") : "").split("agentrun: your message").length - 1;
    await until(() => said() > 0);
    const before = seen.requests.length;
    await until(() => seen.requests.length > before + 1, 45_000);
    await sleep(1_000);
    assert.equal(said(), 1);
    assert.ok(readFileSync(reads, "utf8").includes(JSON.stringify(`agentrun: your message "fix the tests": ${reason}`)));
    job.kill("SIGTERM");
    await closed;
  };
  // The session closes before the run's end is written: the first reads after it may still say the run goes on.
  const endsWithIt = async (staleReads) => {
    const { dir, claude, env } = setUp(t, `claude-withdrawn-end-${staleReads}`);
    const sent = join(dir, "sent");
    const { base } = await standIn(t, { first: "running", closeWith: { code: 1000, reason: "the run ended", afterMs: 300, once: sent, staleReads }, endsWith: { status: "input_required", pending: { kind: "stopped" }, refused_messages } });
    const reads = join(dir, "reads.txt");
    const job = spawn(process.execPath, [BIN, "claude", "--run", "run-7", "--base-url", base, "--claude", claude], { cwd: dir, env: { ...env, FAKE_READS: reads, FAKE_SENDS: sent, FAKE_STAY_MS: "60000" }, stdio: "ignore" });
    const closed = once(job, "close");
    t.after(() => job.kill("SIGKILL"));
    const said = () => (existsSync(reads) ? readFileSync(reads, "utf8") : "");
    await until(() => said().includes("agentrun: your message") && said().includes("was stopped from outside this terminal"), 45_000);
    assert.ok(said().includes(JSON.stringify(`agentrun: your message "fix the tests": ${reason}`)), said());
    assert.deepEqual([said().split("agentrun: your message").length, said().split("was stopped from outside").length, job.exitCode], [2, 2, null], "each said once, and the TUI stays");
    job.kill("SIGTERM");
    await closed;
  };
  await Promise.all([goesOn(), endsWithIt(0), endsWithIt(3)]);
});

test("left while a message typed in a cut still waits for the run: it is named by its words, never silent", async (t) => {
  const { dir, claude, env } = setUp(t, "claude-unsent");
  const { base, seen } = await standIn(t, { first: "running", closeWith: { code: 1012, reason: "restarting", afterMs: 0, once: env.SAW }, endsWith: { status: "running" } });
  const out = await cli({ ...env, FAKE_SENDS: join(dir, "sent"), FAKE_STAY_MS: "3000" }, ["claude", "--run", "run-7", "--base-url", base, "--claude", claude], { cwd: dir });
  assert.match(out.err, /agentrun claude: your message "fix the tests" was not sent: the terminal closed before the run was back/);
  assert.deepEqual(seen.messages, []);
});

waiting(12, "a run that asks, or has ended, while its session is gone: the TUI stays and says so, and what is typed goes to the run under its own id; a refusal is said in the server's words", { timeout: 90_000 }, async (t) => {
  const asks = { status: "input_required", pending: { kind: "question", question: "Which\u001b color?", asked_at: "2026-01-01T00:00:00.000Z" } };
  const said = async (name, endsWith, words, as, messageAnswers = []) => {
    const { dir, claude, env } = setUp(t, `claude-away-${name}`);
    const { base, seen } = await standIn(t, { first: "running", closeWith: { code: 1012, reason: "restarting", afterMs: 0, once: env.SAW }, endsWith, messageAnswers });
    const reads = join(dir, "reads.txt");
    const job = spawn(process.execPath, [BIN, "claude", "--run", "run-7", "--base-url", base, "--claude", claude], { cwd: dir, env: { ...env, FAKE_READS: reads, FAKE_SENDS: join(dir, "sent"), FAKE_SENDS_AFTER: "agentrun: the run", FAKE_SAID: join(dir, "said"), FAKE_STAY_MS: "60000" }, stdio: "ignore" });
    const closed = once(job, "close");
    t.after(() => job.kill("SIGKILL"));
    await until(() => existsSync(join(dir, "said")), 45_000);
    assert.ok(readFileSync(reads, "utf8").includes(words), readFileSync(reads, "utf8"));
    assert.deepEqual([seen.messages, job.exitCode], [[{ key: "typed-1", content: "fix the tests", ...as }], null]);
    job.kill("SIGTERM");
    await closed;
    return readFileSync(join(dir, "said"), "utf8");
  };
  const [question, paused, moved, ended] = await Promise.all([
    said("asks", asks, "agentrun: the run asks you: Which color? Your next message here is the answer.", { question_asked_at: "2026-01-01T00:00:00.000Z" }),
    // Its host paused it at that question: its answer goes the same way.
    said("paused", { ...asks, pending: { ...asks.pending, kind: "stopped", pause: "question" } }, "agentrun: the run asks you: Which color? Your next message here is the answer.", { question_asked_at: "2026-01-01T00:00:00.000Z" }),
    said("moved", asks, "agentrun: the run asks you: Which color?", { question_asked_at: "2026-01-01T00:00:00.000Z" }, [{ status: 412, message: "Not sent: the run waits on another question" }]),
    said("ended", { status: "completed", result: { final_answer: "All 12 pass." } }, "All 12 pass.", { expect_mode: "follow_up" }, [{ status: 402, message: "this run's budget is spent" }]),
  ]);
  assert.match(question, /^HTTP\/1\.1 200/);
  assert.match(paused, /^HTTP\/1\.1 200/);
  assert.match(moved, /your message was not sent: the run has gone on meanwhile/);
  assert.match(ended, /this run's budget is spent/);
});

waiting(9, "a run that asks with choices while its session is gone: what is picked in Claude Code's own picker goes to the run as the answer to that question", { timeout: 60_000 }, async (t) => {
  const { dir, claude, env } = setUp(t, "claude-away-picks");
  const asked_at = "2026-01-01T00:00:00.000Z";
  const questions = [{ question: "Which color?", multiSelect: false, options: [{ label: "Red" }, { label: "Green" }] }];
  const { base, seen } = await standIn(t, { first: "running", closeWith: { code: 1012, reason: "restarting", afterMs: 0, once: env.SAW }, messageAnswers: [{ status: 502, message: "bad gateway" }], endsWith: { status: "input_required", pending: { kind: "question", question: "Which color? [Red, Green]", asked_at, questions } } });
  const reads = join(dir, "reads.txt");
  const job = spawn(process.execPath, [BIN, "claude", "--run", "run-7", "--base-url", base, "--claude", claude], { cwd: dir, env: { ...env, FAKE_READS: reads, FAKE_PICKS: JSON.stringify({ "Which color?": "Green" }), FAKE_STAY_MS: "50000" }, stdio: "ignore" });
  const closed = once(job, "close");
  t.after(() => job.kill("SIGKILL"));
  await until(() => seen.messages.length > 1, 45_000);
  const [{ key, ...message }, second] = seen.messages;
  assert.deepEqual(second, { key, ...message }, "the first got no answer: the picker came back, and the same pick is the same message");
  assert.match(readFileSync(reads, "utf8"), /agentrun: the server did not answer, and may have what you picked\. If the question opens again, pick again: it is still one answer/);
  assert.deepEqual(message, { answers: [{ question: 0, picked: ["Green"] }], question_asked_at: asked_at });
  assert.match(key, /^[0-9a-f-]{36}$/);
  assert.doesNotMatch(readFileSync(reads, "utf8"), /the run asks you/);
  job.kill("SIGTERM");
  await closed;
});

waiting(1, "a run that ended, was sent more from elsewhere and ended again, all while its session is gone: each end comes with the messages and answers before it, the timeline read on from where it stopped; a stopped run, which has no end time, is dialed once for each of its stops", { timeout: 150_000 }, async (t) => {
  const { dir, claude, env } = setUp(t, "claude-away-elsewhere");
  // A page is in the order its rows changed in, each with its place (`seq`) in the run.
  const row = (seq, text, kind = "user_message", { id = `1:${seq}`, ...more } = {}) => ({ id, seq, kind, text, ...more });
  const pages = {
    0: { reset: true, rows: [row(1, HISTORY.history[0].message.content), row(5, "and now?"), row(6, "dropped later")], drop: [], has_more: true, next_after: 700 },
    700: { rows: [row(2, "an answer", "final_answer"), row(3, "from elsewhere"), row(3, "a grade", undefined, { id: "1:3:feedback" }), row(4, "Two fail.", "final_answer"), row(4, "a helper's", "final_answer", { id: "1:4b", parent_tool_use_id: "call-1" }), row(7, "All 12 pass.", "final_answer")], drop: ["1:6"], has_more: false, next_after: 900 },
    900: { rows: [row(5, "and now?"), row(8, "once more"), row(9, "All 12 pass.", "final_answer")], drop: [], has_more: false, next_after: 950 },
    // Another server answers from here: its own count, all of the run again.
    950: { reset: true, rows: [row(1, HISTORY.history[0].message.content), row(2, "an answer", "final_answer"), row(3, "from elsewhere"), row(4, "Two fail.", "final_answer"), row(5, "and now?"), row(7, "All 12 pass.", "final_answer")], drop: [], has_more: true, next_after: 40 },
    40: { rows: [row(8, "once more"), row(9, "All 12 pass.", "final_answer"), row(10, "and this")], drop: [], has_more: false, next_after: 60 },
  };
  const read = (minute) => ({ updated_at: `2026-01-01T00:0${minute}:00.000Z`, result: { final_answer: "All 12 pass." } });
  const end = (minute) => ({ ...read(minute), status: "completed", ended_at: read(minute).updated_at });
  const stop = (minute) => ({ ...read(minute), status: "input_required", pending: { kind: "stopped" }, ended_at: null });
  const { base, seen, turn } = await standIn(t, { first: "running", closeWith: { code: 1012, reason: "restarting", afterMs: 0, once: env.SAW }, endsWith: end(1), timeline: (after) => pages[after] });
  const reads = join(dir, "reads.txt");
  const job = spawn(process.execPath, [BIN, "claude", "--run", "run-7", "--base-url", base, "--claude", claude], { cwd: dir, env: { ...env, FAKE_READS: reads, FAKE_STAY_MS: "140000" }, stdio: "ignore" });
  const closed = once(job, "close");
  t.after(() => job.kill("SIGKILL"));
  // The person's and the agent's messages drawn, oldest first (the stand-in TUI keeps the whole HTTP answer, newest first).
  const drawn = () => {
    const [body = '{"data":[]}'] = existsSync(reads) ? (/\{.*\}/s.exec(readFileSync(reads, "utf8")) ?? []) : [];
    const said = JSON.parse(body).data.map((event) => event.payload).filter((payload) => payload.type === "user" || payload.type === "assistant");
    return said.map(({ message }) => (typeof message.content === "string" ? message.content : message.content.map((block) => block.text).join(""))).reverse();
  };
  await until(() => drawn().at(-1) === "All 12 pass.", 45_000);
  const first = drawn();
  assert.deepEqual(first, ["hello", "an answer", "from elsewhere", "Two fail.", "and now?", "All 12 pass."]);
  turn(stop(2));
  await until(() => drawn().length > first.length + 1, 45_000);
  const second = [...first, "once more", "All 12 pass."];
  assert.deepEqual(drawn(), second);
  // The same stop read again: nothing dials.
  const { upgrades, reads: before } = { upgrades: seen.upgrades.length, reads: seen.reads.length };
  await until(() => seen.reads.length > before, 45_000);
  await sleep(300);
  assert.deepEqual([seen.upgrades.length, seen.reads.length], [upgrades, before + 1], "one read, and no dial");
  turn(stop(3));
  await until(() => drawn().length > second.length, 45_000);
  assert.deepEqual(drawn(), [...second, "and this"]);
  assert.deepEqual(seen.requests.filter((one) => one.includes("/timeline?")).map((one) => /after=(\d+)/.exec(one)[1]), ["0", "700", "900", "950", "40"]);
  job.kill("SIGTERM");
  await closed;
});

/** A 412 to a message sent to go on with an ended run: the run takes it as `mode` by now. */
const takenAs = (mode) => ({ status: 412, message: "Not sent: the run is past that", error: { details: { reason: "mode_not_expected", mode } } });

waiting(11, "a message to go on with an ended run says so: refused by a run that works again it goes as a word to it, and one that asks takes nothing: the terminal says the question", { timeout: 90_000 }, async (t) => {
  const steered = async () => {
    const { posted, said } = await sentToEnded(t, "steer", [takenAs("steer"), {}], { posts: 2 });
    assert.deepEqual(posted, ["follow_up", "steer"].map((expect_mode) => ({ key: "typed-1", content: "fix the tests", expect_mode })));
    assert.match(said, /^HTTP\/1\.1 200/);
  };
  const asks = async () => {
    const question = { status: "input_required", pending: { kind: "question", question: "Which color?", asked_at: "2026-01-01T00:00:00.000Z" } };
    const words = "agentrun: the run asks you: Which color? Your next message here is the answer.";
    const { posted, said, shown } = await sentToEnded(t, "asks-now", [{ ...takenAs("answer"), then: question }], { until: words });
    assert.deepEqual(posted, [{ key: "typed-1", content: "fix the tests", expect_mode: "follow_up" }], "nothing is sent again");
    assert.match(said, /^HTTP\/1\.1 422/);
    assert.match(said, /your message was not sent: the run waits on a question/);
    assert.equal(times(shown, words), 1, shown);
  };
  await Promise.all([steered(), asks()]);
});

waiting(3, "a message a run still ending refused, its line up, goes to it by POST as a follow-up; refused as one to a run at work, it goes naming no mode, never as a steer the run's end would refuse", { timeout: 60_000 }, async (t) => {
  const { dir, claude, env } = setUp(t, "claude-ending");
  const ackWith = { message: "Send it again", data: { error: { details: { reason: "mode_not_expected", mode: "follow_up" } } } };
  const { base, seen } = await standIn(t, { first: "running", ackWith, messageAnswers: [takenAs("steer")] });
  const job = spawn(process.execPath, [BIN, "claude", "--run", "run-7", "--base-url", base, "--claude", claude], { cwd: dir, env: { ...env, FAKE_SENDS: join(dir, "sent"), FAKE_SAID: join(dir, "said"), FAKE_STAY_MS: "60000" }, stdio: "ignore" });
  const closed = once(job, "close");
  t.after(() => job.kill("SIGKILL"));
  await until(() => seen.messages.length >= 2, 45_000);
  await sleep(500);
  assert.deepEqual(seen.messages, [{ key: "typed-1", content: "fix the tests", expect_mode: "follow_up" }, { key: "typed-1", content: "fix the tests" }]);
  job.kill("SIGTERM");
  await closed;
});

/** A refusal that is for now only, naming its wait. */
const later = (retry_after_ms, message = "The server is busy.", status = 503) => ({ status, message, error: { retryable: true, retry_after_ms } });
const goesInLine = (about, words = "The server is busy.") => `agentrun: ${words} It goes in by itself in about ${about}. Keep this terminal open until then.`;
/** `agentrun claude` on a run that ended while its session was gone, one message typed, its POSTs answered by
 *  `messageAnswers`: what was posted, what the TUI's send was answered, and the session's events. */
async function sentToEnded(t, name, messageAnswers, { posts = messageAnswers.length, until: words } = {}) {
  const { dir, claude, env } = setUp(t, `claude-kept-${name}`);
  const { base, seen } = await standIn(t, { first: "running", closeWith: { code: 1012, reason: "restarting", afterMs: 0, once: env.SAW }, endsWith: { status: "completed" }, messageAnswers });
  const reads = join(dir, "reads.txt");
  const job = spawn(process.execPath, [BIN, "claude", "--run", "run-7", "--base-url", base, "--claude", claude], { cwd: dir, env: { ...env, FAKE_READS: reads, FAKE_SENDS: join(dir, "sent"), FAKE_SENDS_AFTER: "agentrun: the run", FAKE_SAID: join(dir, "said"), FAKE_STAY_MS: "60000" }, stdio: "ignore" });
  const closed = once(job, "close");
  t.after(() => job.kill("SIGKILL"));
  await until(() => existsSync(join(dir, "said")) && seen.messages.length >= posts, 45_000);
  if (words) await until(() => readFileSync(reads, "utf8").includes(words), 45_000);
  // No further POST, and the events as the TUI last read them.
  await sleep(1_200);
  job.kill("SIGTERM");
  await closed;
  return { posted: seen.messages, said: readFileSync(join(dir, "said"), "utf8"), shown: readFileSync(reads, "utf8") };
}

waiting(15, "a message the server can't take yet is kept: its words and the wait said once, then sent once more under the same key", { timeout: 60_000 }, async (t) => {
  const { posted, said, shown } = await sentToEnded(t, "taken", [later(200)], { posts: 2, until: goesInLine("1 s") });
  const sent = { key: "typed-1", content: "fix the tests", expect_mode: "follow_up" };
  assert.deepEqual(posted, [sent, sent]);
  assert.match(said, /^HTTP\/1\.1 200/);
  assert.equal(times(shown, goesInLine("1 s")), 1, shown);
  assert.doesNotMatch(shown + said, /may have your message/);
});

waiting(13, "a message refused again after its wait is not sent a third time: the server's words are said", { timeout: 60_000 }, async (t) => {
  const seconds = [["not-yet", later(200, "Still busy.")], ["conflict", { status: 409, message: "Still busy." }], ["fault", { status: 500, message: "Still busy." }]];
  await Promise.all(seconds.map(async ([name, second]) => {
    const { posted, said } = await sentToEnded(t, `twice-${name}`, [later(200), second]);
    assert.equal(posted.length, 2, name);
    assert.match(said, /^HTTP\/1\.1 422/, name);
    assert.match(said, /"agentrun: Still busy\."|"Still busy\."/, name);
  }));
});

waiting(14, "a fault or no answer keeps its words, a refusal is said at once, and a wait past 10 minutes is not waited for: one POST each", { timeout: 60_000 }, async (t) => {
  const lost = /may have your message: send the same words again/;
  const cases = [
    ["fault", { status: 503, message: "The server is busy." }, lost],
    ["no-answer", { lost: true }, lost],
    ["conflict", { status: 409, message: "Another message is first." }, /Another message is first\./],
    ["funds", { status: 402, message: "this run's budget is spent" }, /this run's budget is spent/],
    ["long-429", later(20 * 60_000, "Come back later.", 429), /agentrun: Come back later\."/],
    ["long-503", later(20 * 60_000, "Come back later."), /agentrun: Come back later\."/],
  ];
  await Promise.all(cases.map(async ([name, answer, words]) => {
    const { posted, said, shown } = await sentToEnded(t, name, [answer]);
    assert.equal(posted.length, 1, name);
    assert.match(said, /^HTTP\/1\.1 422/, name);
    assert.match(said, words, name);
    assert.doesNotMatch(shown, /goes in by itself/, name);
  }));
});

test("left while a message is kept for the server's wait: it is not sent, and the last line says so", { timeout: 60_000 }, async (t) => {
  const { dir, claude, env } = setUp(t, "claude-kept-left");
  const { base, seen } = await standIn(t, { first: "running", closeWith: { code: 1012, reason: "restarting", afterMs: 0, once: env.SAW }, endsWith: { status: "completed" }, messageAnswers: [later(4_000)] });
  const out = await cli({ ...env, FAKE_READS: join(dir, "reads.txt"), FAKE_SENDS: join(dir, "sent"), FAKE_SENDS_AFTER: "agentrun: the run", FAKE_LEAVES: "1", FAKE_STAY_MS: "50000" }, ["claude", "--run", "run-7", "--base-url", base, "--claude", claude], { cwd: dir });
  assert.equal(out.code, 0, out.err);
  assert.equal(seen.messages.length, 1);
  assert.equal(out.err.trimEnd().split("\n").at(-1), 'agentrun claude: your message "fix the tests" was not sent: the terminal closed before the run was back', out.err);
});

waiting(4, "left while words whose first answer was lost are kept: the last line says the run may have them", { timeout: 60_000 }, async (t) => {
  const { dir, claude, env } = setUp(t, "claude-kept-doubt");
  const { base, seen } = await standIn(t, { first: "running", closeWith: { code: 1012, reason: "restarting", afterMs: 0, once: env.SAW }, endsWith: { status: "completed" }, messageAnswers: [{ lost: true }, later(10_000)] });
  const out = await cli({ ...env, FAKE_READS: join(dir, "reads.txt"), FAKE_SENDS: join(dir, "sent"), FAKE_SENDS_AFTER: "agentrun: the run", FAKE_AGAIN: "1", FAKE_LEAVES: "1", FAKE_STAY_MS: "50000" }, ["claude", "--run", "run-7", "--base-url", base, "--claude", claude], { cwd: dir });
  assert.equal(out.code, 0, out.err);
  assert.equal(seen.messages.length, 2);
  assert.equal(out.err.trimEnd().split("\n").at(-1), 'agentrun claude: the run may still have taken your message "fix the tests": read it before you send it again', out.err);
  assert.doesNotMatch(out.err, /was not sent/);
});

test("left while its run had ended, nothing typed here: its end is said, not that it holds a short while", { timeout: 60_000 }, async (t) => {
  const { dir, claude, env } = setUp(t, "claude-left-over");
  const { base } = await standIn(t, { first: "running", closeWith: { code: 1000, reason: "the run ended", afterMs: 0, once: env.SAW }, endsWith: { status: "completed" } });
  const out = await cli({ ...env, FAKE_STAY_MS: "4000" }, ["claude", "--run", "run-7", "--base-url", base, "--claude", claude], { cwd: dir });
  assert.equal(out.code, 0, out.err);
  assert.match(out.err, /agentrun claude: run run-7 ended \(completed\)/);
  assert.doesNotMatch(out.err, /holds a short while|keeps its conversation/);
});

const LEFT_REASON = "the run was stopped before this message was taken, so it did not run: send it again";
const LEFT_REFUSED = [{ message_id: "typed-1", reason: LEFT_REASON, refused_at: "2026-01-01T00:00:00.000Z" }];
/** `agentrun claude --run run-7` left at once, or once its message is sent (`sends`); `since`: when it left or sent. */
async function leaves(t, name, options, sends = true) {
  const { dir, claude, env } = setUp(t, `claude-left-${name}`);
  const { base, seen } = await standIn(t, options);
  const sent = join(dir, "sent");
  const out = await cli({ ...env, ...(sends ? { FAKE_SENDS: sent } : {}), FAKE_LEAVES: "1", FAKE_STAY_MS: "50000" }, ["claude", "--run", "run-7", "--base-url", base, "--claude", claude], { cwd: dir });
  assert.equal(out.code, 0, out.err);
  return { out, seen, base, since: statSync(sends ? sent : env.SAW).mtimeMs, ended: Date.now() };
}

test("left right after a message the run refused, before any watching read: it is named in the run's words before the way back, or before the run's end", { timeout: 60_000 }, async (t) => {
  const named = `agentrun claude: your message "fix the tests": ${LEFT_REASON}\n`;
  const goesOn = async () => {
    const { out, base } = await leaves(t, "refused", { first: { status: "running", refused_messages: LEFT_REFUSED } });
    assert.equal(out.err.split("your message").length, 2, out.err);
    assert.ok(out.err.includes(`${named}agentrun claude: run run-7 keeps its conversation, so you can continue with agentrun claude --run run-7 --base-url ${base}\n`), out.err);
  };
  const endedMeanwhile = async () => {
    const { out } = await leaves(t, "ended", { first: { status: "input_required", pending: { kind: "stopped" }, refused_messages: LEFT_REFUSED } });
    assert.ok(out.err.includes(`${named}agentrun claude: run run-7 ended (stopped): its Claude Code session with it`), out.err);
    assert.doesNotMatch(out.err, /holds a short while|keeps its conversation/);
  };
  await goesOn();
  await endedMeanwhile();
});

test("left having typed nothing, no read of the run after the TUI; a read after it that goes unanswered changes nothing and is soon given up", { timeout: 60_000 }, async (t) => {
  const typedNothing = async () => {
    const { out, seen, since } = await leaves(t, "silent", { first: { status: "running", refused_messages: LEFT_REFUSED } }, false);
    assert.deepEqual(seen.reads.filter((at) => at >= since), [], "no read after the TUI");
    assert.match(out.err, /keeps its conversation/);
    assert.doesNotMatch(out.err, /your message/);
  };
  const unanswered = async () => {
    const { out, since, ended } = await leaves(t, "unanswered", { stall: true });
    assert.ok(ended - since < 4_000, `ended ${ended - since} ms after the message`);
    assert.match(out.err, /^agentrun claude: run run-7 keeps its conversation/m);
    assert.doesNotMatch(out.err, /your message|abort|timed? ?out/i);
  };
  await typedNothing();
  await unanswered();
});

waiting(2, "a 429 on a watching read closes nothing: the run is read again no sooner than its Retry-After says, and an end no message goes on from is still said", { timeout: 60_000 }, async (t) => {
  const { dir, claude, env } = setUp(t, "claude-limited");
  // The 429 on the read for the effort, then, that one answered, on the first watching read.
  for (const before of [[], [200]]) {
    const run = { status: "running" };
    const at = before.length;
    const { base, seen } = await standIn(t, { first: run, runAnswers: [...before, { status: 429, headers: { "retry-after": "8" } }] });
    const ended = until(() => seen.reads.length > at).then(() => Object.assign(run, { status: "cancelled" }));
    const out = await cli({ ...env, FAKE_STAY_MS: "40000" }, ["claude", "--run", "run-7", "--base-url", base, "--claude", claude], { cwd: dir });
    await ended;
    assert.equal(out.code, 0, out.err);
    assert.match(out.err, /agentrun claude: run run-7 ended \(cancelled\)/);
    assert.doesNotMatch(out.err, /rate_limited/);
    assert.ok(seen.reads[at + 1] - seen.reads[at] >= 8_000, `read again ${seen.reads[at + 1] - seen.reads[at]} ms after the 429`);
  }
});

waiting(10, "a 429 on the read that tells a paused run from one gone closes nothing: the TUI stays, and the run is read again after the wait it asks for", { timeout: 60_000 }, async (t) => {
  const { dir, claude, env } = setUp(t, "claude-paused-limited");
  // The connection lost, and the run paused meanwhile: the dial after it finds no session, and the run's read says why.
  const { base, seen } = await standIn(t, { closeWith: { code: 1012, reason: "restarting", afterMs: 300, once: env.SAW }, endsWith: { status: "input_required", state: "idle", idle_paused: true }, runAnswers: [200, { status: 429, headers: { "retry-after": "2" } }] });
  const job = spawn(process.execPath, [BIN, "claude", "--run", "run-7", "--base-url", base, "--claude", claude], { cwd: dir, env: { ...env, FAKE_STAY_MS: "40000" }, stdio: "ignore" });
  const closed = once(job, "close");
  t.after(() => job.kill("SIGKILL"));
  await until(() => job.exitCode !== null || seen.reads.length > 2);
  await sleep(1_000);
  assert.equal(job.exitCode, null, "the TUI stays");
  assert.ok(seen.reads[2] - seen.reads[1] >= 2_000, `read again ${seen.reads[2] - seen.reads[1]} ms after the 429`);
  job.kill("SIGTERM");
  await closed;
});

test("a turn stopped with a call open is drawn as interrupted within about 5 seconds, though an open terminal reads its run every 15", { timeout: 60_000 }, async (t) => {
  const { dir, claude, env } = setUp(t, "claude-cut-soon");
  const run = { status: "working", state: "working" };
  const { base, seen, send } = await standIn(t, { first: run });
  const reads = join(dir, "reads.txt");
  const job = spawn(process.execPath, [BIN, "claude", "--run", "run-7", "--base-url", base, "--claude", claude], { cwd: dir, env: { ...env, FAKE_READS: reads, FAKE_STAY_MS: "50000" }, stdio: "ignore" });
  const closed = once(job, "close");
  t.after(() => job.kill("SIGKILL"));
  // Past the first watching read, so that only the stop makes the next one come before its time.
  await until(() => seen.reads.length > 0 && existsSync(reads));
  send({ type: "assistant", uuid: "a-1", message: { id: "m-1", role: "assistant", content: [{ type: "tool_use", id: "t-1", name: "mcp__hands__bash", input: { command: "sleep 45" } }] } });
  send({ type: "result", uuid: "r-1", subtype: "error_during_execution", is_error: true, duration_ms: 1, num_turns: 1, result: "" });
  Object.assign(run, { state: "idle" });
  const stopped = Date.now();
  await until(() => readFileSync(reads, "utf8").includes('"non_execution_kind":"cancelled"'));
  assert.ok(Date.now() - stopped < 7_000, `drawn ${Date.now() - stopped} ms after the stop`);
  // And 15 seconds between reads again after it.
  await sleep(6_000);
  assert.equal(seen.reads.length, 2);
  job.kill("SIGTERM");
  await closed;
});

waiting(6, "a call a stop cut is drawn as interrupted once the run reads idle or stopped, and not while the run works, waits for an approval or has completed", { timeout: 60_000 }, async (t) => {
  const history = { history: [{ type: "assistant", uuid: "a-1", message: { id: "m-1", role: "assistant", content: [{ type: "tool_use", id: "t-1", name: "mcp__hands__bash", input: { command: "sleep 45" } }] } }], open: false };
  const attached = async (state, status = "working", then) => {
    const { dir, claude, env } = setUp(t, `claude-cut-${status}-${state}`);
    const run = { status, state };
    const { base, seen } = await standIn(t, { first: run, history });
    const reads = join(dir, "reads.txt");
    const job = spawn(process.execPath, [BIN, "claude", "--run", "run-7", "--base-url", base, "--claude", claude], { cwd: dir, env: { ...env, FAKE_READS: reads, FAKE_STAY_MS: "40000" }, stdio: "ignore" });
    const closed = once(job, "close");
    t.after(() => job.kill("SIGKILL"));
    await until(() => existsSync(reads));
    Object.assign(run, then);
    const before = seen.requests.length;
    await until(() => seen.requests.length > before + (then ? 0 : 1));
    const marked = () => readFileSync(reads, "utf8").includes('"non_execution_kind":"cancelled"');
    // The mark is waited for where it must come; where it must not, one look after a fixed pause. The assertion names the case.
    const cut = state === "idle" || then?.pending?.kind === "stopped";
    if (cut) await until(marked, 10_000).catch(() => {});
    else await sleep(1_000);
    assert.equal(marked(), cut, then?.status ?? state);
    job.kill("SIGTERM");
    await closed;
  };
  await Promise.all([attached("idle"), attached("working"), attached("waiting", "input_required"), attached("working", "working", { status: "completed", state: "idle" }), attached("working", "stopped", { status: "input_required", state: "idle", pending: { kind: "stopped" } })]);
});

terminalEnds("claude", "Claude Code", async (t, run, watch) => {
  const { dir, claude, env } = setUp(t, "claude-last");
  // A normal close without the end marker lets a completed or stopped run close instead of waiting for input.
  const reason = run?.status === "failed" || !run ? "the run ended" : "";
  const { base } = await standIn(t, watch ? { first: run } : {
    closeWith: { code: 1000, reason, afterMs: 300 }, endsWith: run, runAnswers: run ? [] : Array(100).fill(403),
  });
  const out = await cli({ ...env, FAKE_STAY_MS: "30000" }, ["claude", "--agent", "coder", "--base-url", base, "--claude", claude], { cwd: dir });
  return { ...out, base };
});

waiting(7, "the run's end closes the TUI and says so; a message too large for the run's socket (1009) is said in plain words, exit 1", { timeout: 60_000 }, async (t) => {
  const { dir, claude, env } = setUp(t, "claude-end");
  const ended = await standIn(t, { closeWith: { code: 1000, reason: "the run ended", afterMs: 300 }, endsWith: "cancelled" });
  const started = Date.now();
  const out = await cli({ ...env, FAKE_STAY_MS: "30000" }, ["claude", "--agent", "coder", "--base-url", ended.base, "--claude", claude], { cwd: dir });
  assert.equal(out.code, 0, out.err);
  assert.ok(Date.now() - started < 20_000, "closed at the run's end, not left");
  assert.match(out.err, /agentrun claude: run run-7 ended \(cancelled\): its Claude Code session with it\n$/);
  assert.doesNotMatch(out.out + out.err, /claude --cloud/);
  assert.deepEqual(readdirSync(join(dir, "tmp")), [], "the launch folder removed once the TUI exited, after its last write");

  const big = await standIn(t, { closeWith: { code: 1009, reason: "", afterMs: 300 } });
  const tooBig = await cli({ ...env, FAKE_STAY_MS: "30000" }, ["claude", "--run", "run-7", "--base-url", big.base, "--claude", claude], { cwd: dir });
  assert.equal(tooBig.code, 1, tooBig.err);
  assert.ok(tooBig.err.includes(`agentrun claude: a message was too large for the run's connection, so the server closed it. The run goes on.\n  To attach again: agentrun claude --run run-7 --base-url ${big.base}\n`), tooBig.err);

  // A session that went and is refused since: a run that waits at its cap is said to, with the raise its server suggests;
  // one that ended meanwhile is said to have. Neither gets the refusal's bare 404. One stopped at its cap between two
  // turns has its session closed as a run's end is, and is still said to wait.
  const waiting = { status: "input_required", pending: { kind: "budget", cap_usd: 1.06, suggested_cap_usd: 5 } };
  const waits = /run run-7 is paused at its cap\. To go on: agentrun runs raise-cap run-7 --max-cost-usd 5 --base-url \S+, then attach again\n {2}To attach again: agentrun claude --run run-7/;
  for (const [endsWith, words, code, closeWith] of [[waiting, waits, 1], [waiting, waits, 1, { code: 1000, reason: "the run ended" }], [{ status: "cancelled" }, /run run-7 ended \(cancelled\): its Claude Code session with it\n$/, 0]]) {
    const gone = await standIn(t, { closeWith: { code: 1001, reason: "", ...closeWith, afterMs: 300 }, endsWith });
    const said = await cli({ ...env, FAKE_STAY_MS: "30000" }, ["claude", "--run", "run-7", "--base-url", gone.base, "--claude", claude], { cwd: dir });
    assert.match(said.err, words);
    assert.doesNotMatch(said.err, /refused/);
    assert.equal(said.code, code, said.err);
    // Named with --run then, it says the same at once, and is not waited for.
    if (code) assert.match((await cli(env, ["claude", "--run", "run-7", "--base-url", gone.base, "--claude", claude], { cwd: dir })).err, /Run run-7 is paused at its cap\. To go on: agentrun runs raise-cap run-7 --max-cost-usd 5/);
  }

  // A TUI that takes no SIGTERM is ended all the same: the run's end never leaves the command waiting. The
  // run ends only once the TUI's handler that ignores SIGTERM is in place (it wrote its own SAW), so the SIGTERM alone
  // can never end it.
  const hungSaw = join(dir, "hung-saw.json");
  const hung = await standIn(t, { closeWith: { code: 1000, reason: "the run ended", afterMs: 300, once: hungSaw }, endsWith: "cancelled" });
  const hungAt = Date.now();
  const hangs = await cli({ ...env, SAW: hungSaw, FAKE_STAY_MS: "60000", FAKE_HANG: "1" }, ["claude", "--run", "run-7", "--base-url", hung.base, "--claude", claude], { cwd: dir });
  assert.equal(hangs.code, 0, hangs.err);
  assert.ok(Date.now() - hungAt < 20_000, `ended ${Date.now() - hungAt} ms in, its TUI killed`);
  assert.match(hangs.err, /run run-7 ended \(cancelled\)/);
  assert.deepEqual(readdirSync(join(dir, "tmp")), [], "its launch folder removed");
});

test("a close that refuses the terminal (1008, 4401, 4403) is said by its reason alone, never with the command to attach again, exit 1", { timeout: 60_000 }, async (t) => {
  const { dir, claude, env } = setUp(t, "claude-refused-close");
  for (const code of [4403, 1008, 4401]) {
    const { base } = await standIn(t, { closeWith: { code, reason: "this terminal may not attach", afterMs: 300 } });
    const out = await cli({ ...env, FAKE_STAY_MS: "30000" }, ["claude", "--run", "run-7", "--base-url", base, "--claude", claude], { cwd: dir });
    assert.equal(out.code, 1, out.err);
    assert.ok(out.err.endsWith("agentrun claude: this terminal may not attach\n"), out.err);
    assert.doesNotMatch(out.err, /To attach again/);
  }
});

/** A platform package as npm publishes the SDK's (package/claude), its binary FAKE_CLAUDE; and a registry serving it. */
async function registry(t, bytes) {
  const asked = [];
  const server = createServer((req, res) => {
    if (stranger(req, res)) return;
    asked.push(req.url);
    res.writeHead(200).end(bytes);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  return { asked, url: `http://127.0.0.1:${server.address().port}` };
}
function packageOf(dir, mode = 0o755) {
  mkdirSync(join(dir, "pkg", "package"), { recursive: true });
  chmodSync(join(dir, "pkg", "package"), mode);
  fakeClaude(join(dir, "pkg", "package"));
  execFileSync("tar", ["-czf", join(dir, "claude.tgz"), "-C", join(dir, "pkg"), "package"]);
  const bytes = readFileSync(join(dir, "claude.tgz"));
  return { bytes, integrity: `sha512-${createHash("sha512").update(bytes).digest("base64")}` };
}

test("the pinned Claude Code: fetched once from the SDK's platform package, held to its integrity before it is unpacked, and run from the cache after; another package is refused and nothing of it kept", async (t) => {
  const { dir, env } = scratch("claude-pin");
  // A package whose folder others may write, unpacked under a umask that keeps that (002, a common one): it is made this
  // user's alone, so the cache is run from after.
  const made = packageOf(dir, 0o775);
  const { asked, url } = await registry(t, made.bytes);
  const pinEnv = { ...env, npm_config_registry: url };
  const umask = process.umask(0o002);
  t.after(() => process.umask(umask));
  const first = await pinnedClaude({ env: pinEnv, io: quiet, platform: "linux-x64", integrity: { "linux-x64": made.integrity } });
  assert.equal(first, join(dir, ".cache", "agentrun", "claude", `${CLAUDE_VERSION}-linux-x64`, "package", "claude"));
  assert.match(execFileSync(first, ["--version"], { encoding: "utf8" }), /^2\.1\.358 \(Claude Code\)/);
  assert.deepEqual(asked, [`/@anthropic-ai/claude-agent-sdk-linux-x64/-/claude-agent-sdk-linux-x64-${CLAUDE_SDK_VERSION}.tgz`]);
  assert.equal(await pinnedClaude({ env: pinEnv, io: quiet, platform: "linux-x64", integrity: { "linux-x64": made.integrity } }), first);
  assert.equal(asked.length, 1, "kept: asked once");

  const other = scratch("claude-pin-bad");
  const otherEnv = { ...other.env, npm_config_registry: url };
  await assert.rejects(pinnedClaude({ env: otherEnv, io: quiet, platform: "linux-x64" }), (error) => error instanceof PinError && /the Claude Code 2\.1\.358 package fetched for linux-x64 is not the pinned one/.test(error.message));
  assert.deepEqual(readdirSync(join(other.dir, ".cache", "agentrun", "claude")), [], "no folder, no tarball, nothing unpacked");
  await assert.rejects(pinnedClaude({ env: otherEnv, io: quiet, platform: "sunos-sparc" }), /no pinned Claude Code 2\.1\.358 for this machine \(sunos-sparc\)/);

  // A package whose program is a link (to a program anywhere) is checked where it was put and refused, never removed
  // here: the next fetch names the folder to remove.
  const linked = scratch("claude-pin-link");
  mkdirSync(join(linked.dir, "pkg", "package"), { recursive: true, mode: 0o755 });
  symlinkSync(fakeClaude(linked.dir, "outside-claude"), join(linked.dir, "pkg", "package", "claude"));
  execFileSync("tar", ["-czf", join(linked.dir, "linked.tgz"), "-C", join(linked.dir, "pkg"), "package"]);
  const linkedBytes = readFileSync(join(linked.dir, "linked.tgz"));
  const linkedRegistry = await registry(t, linkedBytes);
  await assert.rejects(pinnedClaude({ env: { ...linked.env, npm_config_registry: linkedRegistry.url }, io: quiet, platform: "linux-x64", integrity: { "linux-x64": `sha512-${createHash("sha512").update(linkedBytes).digest("base64")}` } }), (error) => error instanceof PinError && /could not be put in .*: its program is not a file of this user's alone\. Remove .*claude\/2\.1\.358/.test(error.message));
  await assert.rejects(pinnedClaude({ env: { ...linked.env, npm_config_registry: linkedRegistry.url }, io: quiet, platform: "linux-x64", integrity: { "linux-x64": made.integrity } }), (error) => error instanceof PinError && /2\.1\.358-linux-x64 holds no Claude Code 2\.1\.358 this user alone could have changed/.test(error.message));

  // The folder a fetch goes in, and the one holding it, are checked before anything is fetched: others may write one, or
  // it is a link.
  for (const how of ["others may write it", "a link", "others may write the one holding it"]) {
    const bad = scratch("claude-pin-root");
    let root = join(bad.dir, ".cache", "agentrun", "claude");
    mkdirSync(join(bad.dir, ".cache", "agentrun"), { recursive: true, mode: 0o700 });
    if (how === "others may write the one holding it") {
      chmodSync(join(bad.dir, ".cache", "agentrun"), 0o770);
      root = join(bad.dir, ".cache", "agentrun");
    } else if (how === "a link") {
      mkdirSync(join(bad.dir, "elsewhere"), { mode: 0o700 });
      symlinkSync(join(bad.dir, "elsewhere"), root);
    } else {
      mkdirSync(root);
      chmodSync(root, 0o770);
    }
    const before = asked.length;
    await assert.rejects(pinnedClaude({ env: { ...bad.env, npm_config_registry: url }, io: quiet, platform: "linux-x64", integrity: { "linux-x64": made.integrity } }), (error) => error instanceof PinError && error.message.startsWith(`${root} is not this user's alone`), how);
    assert.equal(asked.length, before, `${how}: nothing fetched`);
  }
});

test("the Claude Code to run: --claude, then CLAUDE_BIN, then the cached pinned one, then claude on PATH only when it says the pinned version, else the pinned package", async (t) => {
  const { dir, env: base0 } = scratch("claude-which");
  const bin = join(dir, "bin");
  mkdirSync(bin);
  const own = fakeClaude(bin);
  const { asked, url } = await registry(t, "not the pinned package");
  const ran = `${own}.ran`;
  const env = { ...base0, PATH: `${bin}:${base0.PATH}`, npm_config_registry: url, AGENTRUN_API_KEY: TOKEN, ANTHROPIC_API_KEY: "fake", NODE_OPTIONS: "--require /x.js" };
  const said = [];
  const io = { stderr: { write: (text) => said.push(text) } };
  const given = fakeClaude(dir, "given-claude");
  assert.equal(await claudeToRun({ given, env, io, platform: "linux-x64" }), given);
  assert.equal(await claudeToRun({ env: { ...env, CLAUDE_BIN: given }, io, platform: "linux-x64" }), given);
  assert.equal(await claudeToRun({ given: "claude", env, io, platform: "linux-x64" }), own, "a bare name found on PATH");
  await assert.rejects(claudeToRun({ given: "/opt/claude", env, io, platform: "linux-x64" }), (error) => error instanceof PinError && /--claude \/opt\/claude: no program there this user may run/.test(error.message));
  await assert.rejects(claudeToRun({ env: { ...env, CLAUDE_BIN: "/opt/own" }, io, platform: "linux-x64" }), /CLAUDE_BIN \/opt\/own: no program there this user may run/);
  assert.equal(await claudeToRun({ env, io, platform: "linux-x64" }), own, "the pinned version on PATH, run by its path");
  const versionRun = JSON.parse(readFileSync(ran, "utf8"));
  for (const key of ["AGENTRUN_API_KEY", "ANTHROPIC_API_KEY", "NODE_OPTIONS", "npm_config_registry"]) assert.ok(!versionRun.includes(key), `${key} reached the --version run`);
  assert.ok(versionRun.includes("PATH") && versionRun.includes("HOME"));
  assert.deepEqual(asked, []);
  writeFileSync(`${own}.version`, "2.1.337");
  await assert.rejects(claudeToRun({ env, io, platform: "linux-x64" }), /is not the pinned one/);
  rmSync(`${own}.version`);
  assert.match(said.join(""), /agentrun claude: your claude is 2\.1\.337 and the run's harness runs 2\.1\.358: running the pinned one \(yours is left as it is\)/);
  assert.equal(asked.length, 1);
  const cached = join(dir, ".cache", "agentrun", "claude", `${CLAUDE_VERSION}-linux-x64`, "package");
  mkdirSync(cached, { recursive: true, mode: 0o700 });
  fakeClaude(cached);
  rmSync(ran);
  assert.equal(await claudeToRun({ env, io, platform: "linux-x64" }), join(cached, "claude"));
  assert.equal(existsSync(ran), false, "the claude on PATH never run, not even for its version");
  // One an older CLI unpacked under umask 002: its inner folder others may write, in a folder no one else may enter.
  chmodSync(cached, 0o775);
  assert.equal(await claudeToRun({ env, io, platform: "linux-x64" }), join(cached, "claude"));
  assert.equal(await pinnedClaude({ env, io: quiet, platform: "linux-x64" }), join(cached, "claude"), "nothing fetched again");
  // A cached one someone else could have changed since it was checked is never run, nor taken as the pinned one: every
  // folder above the one others may write lets them in.
  for (const path of [join(cached, "..", ".."), join(cached, "..")]) chmodSync(path, 0o755);
  assert.equal(await claudeToRun({ env, io, platform: "linux-x64" }), own, "the one on PATH at the pinned version instead");
  await assert.rejects(pinnedClaude({ env, io: quiet, platform: "linux-x64" }), (error) => error instanceof PinError && /holds no Claude Code 2\.1\.358 this user alone could have changed since it was checked: remove that folder/.test(error.message));
  assert.equal(cacheOf({ XDG_CACHE_HOME: "relative/cache" }), join(homedir(), ".cache", "agentrun"), "a relative XDG_CACHE_HOME passed over");
});

test("the laptop's pinned Claude Code is the harness's: its SDK and CLI versions, and each platform package's integrity as the lockfile holds it", async () => {
  const { CLAUDE_AGENT_SDK_VERSION, CLAUDE_CODE_VERSION } = await import("../../run-adapters-claude-agent/dist/versions.js");
  assert.deepEqual([CLAUDE_SDK_VERSION, CLAUDE_VERSION], [CLAUDE_AGENT_SDK_VERSION, CLAUDE_CODE_VERSION]);
  const lock = readFileSync(new URL("../../../pnpm-lock.yaml", import.meta.url), "utf8");
  for (const [platform, pin] of Object.entries(CLAUDE_INTEGRITY)) {
    const locked = new RegExp(`'@anthropic-ai/claude-agent-sdk-${platform}@${CLAUDE_SDK_VERSION.replace(/\./g, "\\.")}':\\n\\s+resolution: \\{integrity: (sha512-[^}]+)\\}`).exec(lock)?.[1];
    assert.equal(pin, locked, platform);
  }
});

test("a SIGTERM or SIGHUP, to the CLI alone or to its group, is passed on to the TUI, and the launch folder goes once the TUI has exited; Ctrl-C (SIGINT to the group) is the TUI's own", { timeout: 120_000 }, async (t) => {
  const { seen, base } = await standIn(t);
  t.after(() => assert.equal(seen.cancels, 0, "a run its TUI came to is never cancelled by a signal"));
  for (const [signal, group] of [["SIGTERM", false], ["SIGHUP", false], ["SIGTERM", true], ["SIGHUP", true], ["SIGINT", true]]) {
    const what = `${signal} to the ${group ? "group" : "CLI"}`;
    const { dir, claude, env } = setUp(t, `claude-signal-${signal}-${group ? "group" : "cli"}`);
    // A group of its own, as a terminal gives a foreground job, so a signal to the group reaches the CLI and its TUI only.
    const child = spawn(process.execPath, [BIN, "claude", "--agent", "coder", "--base-url", base, "--claude", claude], { env: { ...env, FAKE_STAY_MS: "60000" }, cwd: dir, stdio: ["pipe", "pipe", "pipe"], detached: true });
    t.after(() => child.kill("SIGKILL"));
    let err = "";
    child.stderr.on("data", (chunk) => (err += chunk));
    const closed = once(child, "close");
    await until(() => existsSync(join(dir, "saw.json")));
    const { pid } = JSON.parse(readFileSync(join(dir, "saw.json"), "utf8"));
    if (group) process.kill(-child.pid, signal);
    else child.kill(signal);
    const [code, by] = await closed;
    assert.equal(by, null, `${what}: the CLI outlived it`);
    assert.equal(code, signal === "SIGINT" ? 1 : 128 + osConstants.signals[signal], `${what}: ${err}`);
    assert.throws(() => process.kill(pid, 0), { code: "ESRCH" }, `${what}: the TUI is gone`);
    assert.deepEqual(readdirSync(join(dir, "tmp")), [], `${what}: the launch folder removed, after the TUI's last write in it`);
  }
});

test("a pinned package's archive with a member outside its folder (`..`, or an absolute path) writes nothing outside it", async (t) => {
  const { dir, env } = scratch("claude-pin-outside");
  const src = join(dir, "src", "a");
  mkdirSync(join(src, "package"), { recursive: true, mode: 0o755 });
  fakeClaude(join(src, "package"));
  mkdirSync(join(dir, "outside"));
  const absolute = join(dir, "outside", "absolute");
  writeFileSync(absolute, "x");
  writeFileSync(join(dir, "outside", "dotdot"), "x");
  // -P keeps both names as they are: `../../outside/dotdot` (under src/a, it names dir/outside/dotdot) and the absolute one.
  execFileSync("tar", ["-czPf", join(dir, "odd.tgz"), "-C", src, "package", "../../outside/dotdot", absolute]);
  rmSync(join(dir, "outside"), { recursive: true });
  const bytes = readFileSync(join(dir, "odd.tgz"));
  const { url } = await registry(t, bytes);
  const integrity = `sha512-${createHash("sha512").update(bytes).digest("base64")}`;
  await pinnedClaude({ env: { ...env, npm_config_registry: url }, io: quiet, platform: "linux-x64", integrity: { "linux-x64": integrity } }).catch((error) => assert.ok(error instanceof PinError, String(error)));
  assert.equal(existsSync(join(dir, "outside")), false, "nothing at the absolute path");
  // Unpacked in <cache>/agentrun/claude/<a folder of its own>: `../../outside` from there.
  assert.equal(existsSync(join(dir, ".cache", "agentrun", "outside")), false, "nothing above the folder it was unpacked in");
});

test("stopped while it starts (Ctrl-C, a SIGTERM), before its TUI: the run it started is cancelled, and it exits as signalled", { timeout: 90_000 }, async (t) => {
  for (const [signal, group] of [["SIGTERM", false], ["SIGINT", true]]) {
    const { dir, claude, env } = setUp(t, `claude-starting-${signal}`);
    // A session that never comes up: the command waits on it.
    const { seen, base } = await standIn(t, { answers: Array(400).fill(404) });
    const child = spawn(process.execPath, [BIN, "claude", "--agent", "coder", "--base-url", base, "--claude", claude], { env, cwd: dir, stdio: ["pipe", "pipe", "pipe"], detached: true });
    t.after(() => child.kill("SIGKILL"));
    let err = "";
    child.stderr.on("data", (chunk) => (err += chunk));
    const closed = once(child, "close");
    await until(() => seen.upgrades.length >= 2);
    if (group) process.kill(-child.pid, signal);
    else child.kill(signal);
    const [code] = await closed;
    assert.equal(code, 128 + osConstants.signals[signal], `${signal}: ${err}`);
    assert.equal(seen.cancels, 1, `${signal}: the run it started cancelled`);
    assert.match(err, /run run-7: cancellation requested, as its terminal never attached/);
    assert.equal(existsSync(join(dir, "saw.json")), false, "no TUI started");
  }
});

test("stopped while its run is made (SIGINT, SIGTERM): the late run is cancelled once, it exits as signalled, and no TUI starts", { timeout: 60_000 }, async (t) => {
  for (const [signal, group] of [["SIGTERM", false], ["SIGINT", true]]) {
    const { dir, claude, env } = setUp(t, `claude-creating-${signal}`);
    let release;
    const { seen, base } = await standIn(t, {
      onCreate: (_entry, { json }) => void (release = () => json(201, { run_id: "run-7", status: "queued" })),
    });
    const child = spawn(process.execPath, [BIN, "claude", "--agent", "coder", "--base-url", base, "--claude", claude], { env, cwd: dir, stdio: ["pipe", "pipe", "pipe"], detached: group });
    t.after(() => child.kill("SIGKILL"));
    let err = "";
    child.stderr.on("data", (chunk) => (err += chunk));
    const closed = once(child, "close");
    await until(() => seen.creates.length === 1 && release !== undefined);
    if (group) process.kill(-child.pid, signal);
    else child.kill(signal);
    await sleep(80);
    release();
    const [code] = await closed;
    assert.equal(code, 128 + osConstants.signals[signal], `${signal}: ${err}`);
    assert.equal(seen.cancels, 1, `${signal}: one cancel`);
    assert.equal(seen.upgrades.length, 0, `${signal}: no probe started`);
    assert.equal(existsSync(join(dir, "saw.json")), false, `${signal}: no TUI started`);
    assert.match(err, /run run-7: cancellation requested, as its terminal never attached/);
  }
});

test("a stop while it starts that waits on a slow cancel: no TUI is started meanwhile, and no launch folder left; a stop during a refusal's cancel waits on that one cancel", { timeout: 60_000 }, async (t) => {
  // The conversation comes while the cancel is still out.
  const { dir, claude, env } = setUp(t, "claude-starting-slow");
  const { seen, base } = await standIn(t, { historyAfterMs: 600, cancelAfterMs: 1_500 });
  const child = spawn(process.execPath, [BIN, "claude", "--agent", "coder", "--base-url", base, "--claude", claude], { env, cwd: dir, stdio: ["pipe", "pipe", "pipe"] });
  t.after(() => child.kill("SIGKILL"));
  const closed = once(child, "close");
  await until(() => seen.upgrades.length >= 2);
  child.kill("SIGTERM");
  const [code] = await closed;
  assert.equal(code, 143);
  assert.equal(seen.cancels, 1);
  assert.equal(existsSync(join(dir, "saw.json")), false, "no TUI started");
  assert.deepEqual(readdirSync(join(dir, "tmp")), [], "no launch folder");

  // A refusal's cancel still out when the signal comes: one cancel, and the command ends after it is answered.
  const refusedRun = setUp(t, "claude-starting-refused");
  const refusing = await standIn(t, { refused: { status: 409, body: JSON.stringify({ error: { code: "conflict", message: "in use" } }) }, cancelAfterMs: 1_500 });
  const second = spawn(process.execPath, [BIN, "claude", "--agent", "coder", "--base-url", refusing.base, "--claude", refusedRun.claude], { env: refusedRun.env, cwd: refusedRun.dir, stdio: ["pipe", "pipe", "pipe"] });
  t.after(() => second.kill("SIGKILL"));
  const secondClosed = once(second, "close");
  await until(() => refusing.seen.cancels >= 1);
  second.kill("SIGTERM");
  await secondClosed;
  const endedAt = Date.now();
  assert.equal(refusing.seen.cancels, 1, "one cancel");
  assert.ok(refusing.seen.cancelAnswered !== undefined && refusing.seen.cancelAnswered <= endedAt, "ended once the cancel was answered");
});

waiting(0, "a first history that never comes in time ends the command once it says so: the dials the shim was still making stop with it", { timeout: 150_000 }, async (t) => {
  const { dir, claude, env } = setUp(t, "claude-first-late");
  const stalls = await standIn(t, { unansweredAfter: 1 });
  const started = Date.now();
  const out = await cli(env, ["claude", "--run", "run-7", "--base-url", stalls.base, "--claude", claude], { cwd: dir, timeout: 120_000 });
  assert.equal(out.code, 1, out.err);
  assert.match(out.err, /the run's conversation was not read within 60 s/);
  // The shim's fourth dial is out at its 60 s bound (tries 15 s each, 1, 2 and 4 s apart): left to run, it would hold
  // the command to its own 15 s, some 67 s in.
  assert.ok(Date.now() - started < 64_000, `exited ${Date.now() - started} ms in, its dials stopped`);
  assert.ok(stalls.seen.upgrades.length >= 2, "the wait's dial answered, the shim's left unanswered");
});

// Five at once: all but a moment of each is a wait, so two processors carry them, and together they take little longer than
// the longest, which comes first as it holds the command to a time.
describe("agentrun claude: rows that only wait", { concurrency: 5 }, () => {
  for (const { row } of WAITING.sort((a, b) => a.place - b.place)) test(...row);
});
