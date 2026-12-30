// `agentrun muse`: the host that answers Muse Code's TUI from a run's line, on a stand-in socket; the pinned program, fetched
// from its vendor and checked; and the whole command on a stand-in server and a stand-in Muse, which starts itself again
// when its host is gone. The command killed at any moment leaves nothing of it.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { join } from "node:path";
import { test } from "node:test";
import { WebSocket } from "ws";
import { MUSE_PROGRAMS, MUSE_VERSION, pinnedMuse } from "../lib/muse.mjs";
import { MUSE_SPEAKS, NEW_RUN, NO_SHELL, startMuseHost, TEXT_ONLY } from "../lib/muse-host.mjs";
import { BIN, dialed, gone, quiet, said, saysRefused, saysRefusedAtClose, standIn, TOKEN, until, user } from "./run-tui-support.mjs";
import { cli, scratch } from "./support.mjs";

const OWN = "the person's";
const called = (id, name, args) => ({ role: "assistant", content: [{ type: "toolCall", id, name, arguments: args }] });

/** Muse's side of the session's socket: `ask(method, params)` resolves its answer, `drawn()` what was drawn since the last
 *  look: each item in a word or two, and each turn's start and end. */
async function client(data) {
  const runtime = join(data, "muse", "runtime", "muse");
  const entry = JSON.parse(readFileSync(join(runtime, "sessions", "run-7.json"), "utf8"));
  const socket = connect(join(runtime, "attach", entry.attach_endpoint)).setEncoding("utf8");
  const seen = [];
  const asks = new Map();
  let held = "";
  let ids = 0;
  socket.on("error", () => {}).on("data", (chunk) => {
    const lines = (held + chunk).split("\n");
    held = lines.pop();
    for (const line of lines) {
      const message = JSON.parse(line);
      if (message.id !== undefined) asks.get(message.id)?.(message);
      else seen.push(message);
    }
  });
  await once(socket, "connect");
  const ask = (method, params = {}) => new Promise((resolve) => (asks.set(++ids, resolve), socket.write(`${JSON.stringify({ jsonrpc: "2.0", id: ids, method, params: { sessionId: "run-7", ...params } })}\n`)));
  const itemWords = ({ kind, text, tool, status, visibleOutput, held: waits }) => `${kind} ${text ?? tool}${kind === "toolCall" ? ` ${waits ? "waits" : status}${visibleOutput ? `: ${visibleOutput}` : ""}` : ""}`;
  const drawn = () => seen.splice(0).filter(({ method }) => method).map(({ method, params }) => (params.item ? itemWords(params.item) : `${method} ${params.commandId ?? params.terminal}`));
  const prompt = (commandId, text = commandId, more = {}) => ask("turn/start", { commandId, input: [{ type: "text", text }], ...more });
  return { socket, seen, ask, drawn, prompt, itemWords };
}

/** A host on `first`, the run's history, with a Muse whose session is open. `sockets` are the run's, one a dial. */
async function hosted(t, first = { history: [], open: false, model: "m-1" }, more = {}) {
  const data = mkdtempSync("/tmp/ar-muse-test-");
  t.after(() => rmSync(data, { recursive: true, force: true }));
  const { attach, sockets, dials } = dialed(first, more);
  const host = await startMuseHost({ runId: "run-7", folder: () => data, work: "/work", attach, redialMs: 5, awayMs: 5, quietMs: 40, ...more.line });
  t.after(() => host.close());
  const muse = await client(data);
  const opened = (await muse.ask("session/resume")).result;
  await host.attached;
  return { host, sockets, dials, muse, opened, data };
}

test("a run's conversation opens as a session another process hosts: its past, then the turn it works on, live; its controls cut from every string", async (t) => {
  const history = [user("first"), called("c0", "bash", { command: "false" }), { role: "toolResult", toolCallId: "c0", content: [{ type: "text", text: "no" }], isError: true }, said("done\u001b]0;x\u0007"), user("second"), called("c1", "read", { path: "a.txt\u001b[2J" })];
  const { host, muse, opened, sockets: [run], data } = await hosted(t, { history, open: true, truncated: true, model: "m-1" });
  const { state } = opened.history.snapshot;
  assert.deepEqual(state.items.map(muse.itemWords), ["agentMessage agentrun: only the latest part of this run's conversation is shown", "userMessage first", "toolCall command failed: no", "agentMessage done]0;x", "userMessage second", "toolCall read waits"]);
  assert.deepEqual([state.items.at(-1).displayLabel.done, opened.session.modelId, opened.session.status, state.activeTurn.turnId], ["read a.txt[2J", "m-1", "active", state.items.at(-1).turnId]);
  const { result } = await muse.ask("initialize");
  assert.deepEqual([result.serverInfo.version, result.schema.fingerprint], [MUSE_SPEAKS.version, MUSE_SPEAKS.fingerprint]);
  run.event({ type: "tool_execution_start", toolCallId: "c1", toolName: "read", args: {} });
  run.event({ type: "tool_execution_end", toolCallId: "c1", toolName: "read", result: { content: [{ type: "text", text: "text" }] }, isError: false });
  run.event({ type: "agent_settled" });
  await until(() => muse.seen.some(({ method }) => method === "turn/completed"), "the turn's end");
  assert.deepEqual(muse.drawn(), ["toolCall read inProgress", "toolCall read completed: text", "turn/completed completed"]);
  // The folder is one only this user reads, and Muse's entry for the session is held for as long as the host is there.
  for (const path of ["runtime", "sessions", "session-server"]) assert.equal(statSync(join(data, "muse", path)).mode & 0o777, 0o700, path);
  const second = connect(join(data, "muse", "runtime", "muse", "attach", readdirSync(join(data, "muse", "runtime", "muse", "attach"))[0]));
  await once(second, "close");
  host.close();
  await host.gone;
});

test("a command that failed, one refused before it ran too, never stands under Muse's own \"Ran\": its line says Failed, in the past and live", async (t) => {
  const refused = { content: [{ type: "text", text: "Permission denied: it was not run" }], isError: true };
  const { muse, opened, sockets: [run] } = await hosted(t, { history: [user("one"), called("c0", "bash", { command: "echo a" }), { role: "toolResult", toolCallId: "c0", ...refused }], open: true, model: "m-1" });
  const row = ({ tool, status, displayLabel }) => [tool, status, displayLabel?.done];
  assert.deepEqual(row(opened.history.snapshot.state.items.at(-1)), ["command", "failed", "Failed: echo a"]);
  const calls = [["c1", "bash", { command: "echo b" }, refused], ["c2", "read", { path: "b.txt" }, refused], ["c3", "bash", { command: "ls" }, { content: [{ type: "text", text: "b.txt" }], isError: false }]];
  for (const [toolCallId, toolName, args, { content, isError }] of calls) {
    run.event({ type: "message_end", message: called(toolCallId, toolName, args) });
    run.event({ type: "tool_execution_end", toolCallId, toolName, result: { content }, isError });
  }
  const ended = () => muse.seen.filter(({ method }) => method === "item/completed").map(({ params }) => row(params.item));
  await until(() => ended().length === 3, "three rows");
  assert.deepEqual(ended(), [["command", "failed", "Failed: echo b"], ["read", "failed", "Failed: read b.txt"], ["bash", "completed", undefined]]);
});

test("the TUI's own message, one that waits behind it, and one sent from elsewhere: each a turn of its own, ended once", async (t) => {
  const { muse, sockets: [run] } = await hosted(t);
  const [first, second] = [await muse.prompt("one"), await muse.prompt("two")];
  assert.deepEqual([first, second].map(({ result }) => [result.turnId, result.disposition, result.startedNewTurn]), [["one", "started", true], ["two", "queued", false]]);
  assert.deepEqual(run.sent.map(({ event }) => event), [{ type: "prompt", message: "one" }, { type: "prompt", message: "two" }]);
  for (const [text, answer, aborted] of [["one", "a"], ["two", "b", true], ["from elsewhere", "c"]]) {
    run.event({ type: "agent_start" });
    run.event({ type: "message_end", message: user(text) });
    run.event({ type: "message_end", message: said(answer) });
    run.event({ type: "agent_settled", ...(aborted ? { aborted } : {}) });
  }
  await until(() => muse.seen.filter(({ method }) => method === "turn/completed").length === 3, "three ends");
  const drew = muse.drawn();
  const foreign = drew.findLast((line) => line.startsWith("turn/started"));
  assert.notEqual(foreign, "turn/started two");
  assert.deepEqual(drew, [
    "turn/started one", "userMessage one", "agentMessage a", "turn/completed completed", "turn/started two", "userMessage two", "agentMessage b", "turn/completed cancelled",
    foreign, "userMessage from elsewhere", "agentMessage c", "turn/completed completed",
  ]);
});

test("words said before a call and the answer after it, in one turn: neither is the turn's one final answer, of which Muse draws only the first", async (t) => {
  const turn = [user("one"), said("I'll run it."), called("c", "bash", { command: "ls" }), { role: "toolResult", toolCallId: "c", content: [{ type: "text", text: "a" }], isError: false }, said("done")];
  const { muse, sockets: [run], opened } = await hosted(t, { history: turn, open: false, model: "m-1" });
  run.event({ type: "agent_start" });
  for (const message of turn) run.event(message.role === "toolResult" ? { type: "tool_execution_end", toolCallId: "c", toolName: "bash", result: { content: message.content }, isError: false } : { type: "message_end", message });
  run.event({ type: "agent_settled" });
  await until(() => muse.seen.some(({ method }) => method === "turn/completed"), "the turn's end");
  const phases = (items) => items.filter((item) => item?.kind === "agentMessage").map(({ text, messagePhase }) => [text, messagePhase]);
  const both = [["I'll run it.", "commentary"], ["done", "commentary"]];
  assert.deepEqual(phases(muse.seen.map(({ params }) => params?.item)), both, "live");
  assert.deepEqual(phases(opened.history.snapshot.state.items), both, "and in the past it opens with");
});

test("what a terminal can't do is refused in words, and the run hears none of it; a message the run refuses is refused with its words", async (t) => {
  const { muse, sockets: [run] } = await hosted(t);
  const refusals = [
    [await muse.prompt("c", "ls", { userShell: true }), NO_SHELL],
    [await muse.ask("session/userShell", { command: "ls" }), NO_SHELL],
    [await muse.prompt("i", "", { input: [{ type: "image", url: "x" }] }), TEXT_ONLY],
    [await muse.ask("session/start"), NEW_RUN],
    [await muse.ask("session/fork"), NEW_RUN],
    [await muse.ask("session/resume", { sessionId: "another" }), NEW_RUN],
  ];
  for (const [{ error }, words] of refusals) assert.equal(error.message, words);
  assert.match((await muse.ask("session/setModel", { modelId: "x" })).error.message, /the run decides this itself/);
  assert.deepEqual(run.sent, []);
  run.answer = { error: { message: "the run is at its cap" } };
  assert.match((await muse.prompt("late")).error.message, /at its cap/);
  assert.deepEqual(muse.drawn(), [], "nothing of it is on screen");
});

test("Esc stops the run's turn; before a turn has begun it ends the wait on screen", async (t) => {
  const { muse, sockets: [run] } = await hosted(t);
  await muse.prompt("one");
  assert.equal((await muse.ask("turn/interrupt", { commandId: "x", turnId: "one" })).result.status, "accepted");
  assert.deepEqual([run.sent.at(-1).event.type, muse.drawn()], ["abort", ["turn/started one", "turn/completed cancelled"]]);
  run.event({ type: "agent_start" });
  run.event({ type: "message_end", message: user("one") });
  await muse.ask("turn/interrupt", { commandId: "y", turnId: "one" });
  assert.deepEqual(muse.drawn(), ["turn/started one", "userMessage one"], "a turn that runs ends when the run says so");
  run.event({ type: "agent_settled", aborted: true });
  await until(() => muse.drawn().includes("turn/completed cancelled"), "the stop");
});

test("a lost line is dialed again: what came meanwhile is drawn once, and nothing twice; the run's end is final", async (t) => {
  const past = [user("one"), said("a")];
  const { muse, host, sockets } = await hosted(t, undefined, { firsts: [{ history: past, open: false }, { history: [...past, user("two"), said("b")], open: false }] });
  sockets[0].end(1012);
  await until(() => sockets.length === 2 && muse.seen.some(({ method }) => method === "turn/completed"), "the second line");
  assert.deepEqual(muse.drawn().slice(1), ["userMessage two", "agentMessage b", "turn/completed completed"]);
  sockets[1].end(1000, "the run ended");
  assert.deepEqual(await host.closed, { code: 1000, reason: "the run ended" });
});

test("the session's folder is made only once the run has answered, so a command killed while it waits leaves none", async (t) => {
  const data = mkdtempSync("/tmp/ar-muse-test-");
  t.after(() => rmSync(data, { recursive: true, force: true }));
  const { attach } = dialed({ history: [], open: false, model: "m-1" });
  const up = Promise.withResolvers();
  let asked = 0;
  let made = 0;
  const starting = startMuseHost({ runId: "run-7", folder: () => ((made += 1), data), work: "/work", attach: async (how) => ((asked += 1), await up.promise, attach(how)) });
  t.after(async () => (up.resolve(), (await starting).close()));
  await until(() => asked === 1);
  await new Promise(setImmediate);
  assert.equal(made, 0);
  up.resolve();
  await starting;
  assert.equal(made, 1);
});

test("Muse Code comes from its vendor, held to its checksum: kept and run only when it is the pinned one, and fetched once", async () => {
  const { dir, env } = scratch("muse-pin");
  const bytes = Buffer.from("#!/bin/sh\necho muse\n");
  const programs = { "linux-x64": { file: "muse-x86-linux", sha256: createHash("sha256").update(bytes).digest("hex"), size: "1 kB" } };
  const asked = [];
  const from = (body) => ({ env, io: quiet, platform: "linux-x64", programs, get: async (url) => (asked.push(url), new Response(body)) });
  const cache = join(dir, ".cache", "agentrun", "muse");
  await assert.rejects(pinnedMuse(from("another program")), /is not the pinned one .*nothing of it was kept or run/);
  assert.deepEqual(readdirSync(cache), []);
  const program = await pinnedMuse(from(bytes));
  assert.deepEqual([program, readFileSync(program, "utf8")], [join(cache, `${MUSE_VERSION}-linux-x64`, "muse"), String(bytes)]);
  assert.equal(await pinnedMuse(from("never read")), program);
  assert.deepEqual(asked, Array(2).fill(`https://lookaside.facebook.com/lookaside/muse/download/?channel=muse&version=${MUSE_VERSION}&file=muse-x86-linux`));
  await assert.rejects(pinnedMuse({ ...from(bytes), platform: "win32-x64" }), /no pinned Muse Code .* for this machine \(win32-x64\)/);
  assert.ok(MUSE_VERSION.startsWith(`${MUSE_SPEAKS.version}-`));
  // The harness runs the same release: a new pin there needs this command's looked at too.
  const pin = readFileSync(new URL("../../run-adapters-acp/src/pinned-binary.ts", import.meta.url), "utf8").split("export const MUSE_PIN")[1];
  assert.equal(/version: "([^"]+)"/.exec(pin)[1], MUSE_VERSION);
  assert.equal(Object.keys(MUSE_PROGRAMS).length, 4);
});

// The command, on a stand-in server and a stand-in Muse.

/** Muse, as far as the guard can tell: it goes by `mode` (a file beside it). "late" never connects, "stay" opens the run and
 *  stays, "ask" opens it, sends "hello" and exits once that is answered. Once its host is gone it starts itself again, when
 *  it can, and writes `agent`: worse than the real one, which only says so. */
const FAKE_MUSE = `
import { spawnSync } from "node:child_process";
import { appendFileSync, existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { join } from "node:path";
const at = (name) => new URL(name, import.meta.url);
const [self, ...args] = process.argv.slice(2);
if (args[0] === "again") writeFileSync(at("agent"), "again"), process.exit(0);
const mode = readFileSync(at("mode"), "utf8");
const saw = () => writeFileSync(at("saw.json"), JSON.stringify({ pid: process.pid, guard: process.ppid, self, args, env: process.env, cwd: process.cwd(), repository: spawnSync("git", ["rev-parse", "--show-toplevel"], { encoding: "utf8" }).stdout?.trim() }));
setInterval(() => {}, 1000);
if (mode === "late") saw();
else {
  const attach = join(process.env.XDG_DATA_HOME, "muse", "runtime", "muse", "attach");
  const socket = connect(join(attach, readdirSync(attach)[0]), () => ask(1, "session/resume", {}));
  const ask = (id, method, params) => socket.write(JSON.stringify({ jsonrpc: "2.0", id, method, params: { sessionId: args[1], ...params } }) + "\\n");
  let held = "";
  socket.on("data", (chunk) => {
    held += chunk;
    if (mode === "stay" && existsSync(at("saw.json"))) appendFileSync(at("drawn"), chunk);
    if (/"id":1,/.test(held)) (held = ""), saw(), mode === "ask" && ask(2, "turn/start", { commandId: "h", input: [{ type: "text", text: "hello" }] });
    else if (/turn\\/completed/.test(held)) process.exit(0);
  });
  socket.on("error", () => {}).on("close", () => existsSync(self) && spawnSync(self, ["again"]));
}
`;

/** A scratch HOME whose cache holds the stand-in Muse in the pinned one's place. */
function setUp(mode) {
  const { dir, env } = scratch("muse");
  const cache = join(dir, ".cache", "agentrun", "muse", `${MUSE_VERSION}-${process.platform}-${process.arch}`);
  mkdirSync(cache, { recursive: true, mode: 0o700 });
  writeFileSync(join(dir, "fake.mjs"), FAKE_MUSE);
  writeFileSync(join(dir, "mode"), mode);
  writeFileSync(join(cache, "muse"), `#!${process.execPath} ${join(dir, "fake.mjs")}\n`);
  chmodSync(join(cache, "muse"), 0o755);
  delete env.AGENTRUN_MUSE_AGENT;
  const saw = () => existsSync(join(dir, "saw.json")) && readFileSync(join(dir, "saw.json"), "utf8").endsWith("}") && JSON.parse(readFileSync(join(dir, "saw.json"), "utf8"));
  /** Nothing of the launch `tui` is left but which run was open (--continue), and it was not started again. */
  const clean = (tui) => assert.deepEqual([readdirSync(join(dir, ".cache", "agentrun")), readdirSync(cache), existsSync(tui.env.XDG_DATA_HOME), existsSync(join(dir, "agent"))], [["last", "muse"], ["muse"], false, false], mode);
  return { dir, saw, clean, env: { ...env, AGENTRUN_API_KEY: TOKEN, META_API_KEY: OWN, MUSE_TEST: OWN, HTTPS_PROXY: "" } };
}

test("agentrun muse: a new run, Muse attached to it with nothing of the person's, a message answered, and nothing left", { timeout: 60_000 }, async (t) => {
  const { dir, env, saw, clean } = setUp("ask");
  // The person keeps their home folder in git.
  assert.equal(spawnSync("git", ["init", "-q", dir]).status, 0);
  const { seen, base } = await standIn(t, "muse");
  const out = await cli(env, ["muse", "--agent", "muse", "--base-url", base, "--max-cost-usd", "2"], { cwd: dir });
  assert.equal(out.code, 0, out.err);
  assert.deepEqual(seen.creates, [{ input: { content: "" }, max_cost_usd: 2 }]);
  assert.deepEqual([...new Set(seen.upgrades.map(({ url, authorization }) => `${url} ${authorization}`))], [`/v2/runs/run-7/attach/muse Bearer ${TOKEN}`]);
  const tui = saw();
  assert.deepEqual(tui.args, ["attach", "run-7", "--provider", "echo", "--trust-workspace"]);
  for (const path of [tui.cwd, tui.env.HOME, tui.env.XDG_CONFIG_HOME, tui.env.TMPDIR]) assert.ok(path.startsWith(join(dir, ".cache", "agentrun", "muse-")), path);
  assert.deepEqual([tui.env.META_API_KEY, tui.env.MUSE_TEST, tui.env.AGENTRUN_API_KEY, tui.env.HTTPS_PROXY, tui.env.MUSE_NO_AUTO_UPDATE], [undefined, undefined, undefined, "http://127.0.0.1:9", "1"]);
  assert.equal(tui.repository, tui.cwd, "Muse's workspace is its own folder, never the person's repository");
  // A socket's path holds 104 characters on macOS, and Muse's is 54 below its data folder.
  assert.ok(tui.env.XDG_DATA_HOME.length + 54 < 104, tui.env.XDG_DATA_HOME);
  assert.match(out.err, /run-7 keeps its conversation, so you can continue with agentrun muse --run run-7/);
  assert.equal(seen.cancels, 0);
  clean(tui);
  const other = await cli(env, ["muse", "--agent", "coder", "--base-url", base], { cwd: dir });
  assert.match(other.err, /muse harness/);
  assert.equal(seen.creates.length, 1, "an agent on another harness starts nothing");
});

test("the command killed outright, before Muse connects or in the run, or its guard killed alone: Muse ends with it, starts nothing on this machine, and leaves nothing", { timeout: 60_000 }, async (t) => {
  const { base } = await standIn(t, "muse");
  await Promise.all([["late", "command"], ["stay", "command"], ["stay", "guard"]].map(async ([mode, which]) => {
    const { dir, env, saw, clean } = setUp(mode);
    const command = spawn(process.execPath, [BIN, "muse", "--agent", "muse", "--base-url", base], { env, cwd: dir, stdio: "ignore" });
    t.after(() => command.kill("SIGKILL"));
    const tui = await until(saw, `${mode}: Muse`);
    assert.equal(existsSync(tui.self), false, `${mode}: nothing on disk to start it again by`);
    const ended = once(command, "exit");
    if (which === "command") command.kill("SIGKILL");
    else process.kill(tui.guard, "SIGKILL");
    await until(() => gone(tui.pid) && gone(tui.guard), `${mode}, the ${which} killed: Muse's end`, 5_000);
    await ended;
    clean(tui);
  }));
});

test("a message the run did not take is said in Muse once, by its id, and one read as the run ends is said after; nothing is sent again", { timeout: 60_000 }, async (t) => {
  const { seen, base } = await standIn(t, "muse");
  const { dir, env, saw } = setUp("stay");
  const drawn = () => (saw() ? (existsSync(join(dir, "drawn")) ? readFileSync(join(dir, "drawn"), "utf8") : "") : undefined);
  await saysRefused({ seen, drawn, start: () => cli(env, ["muse", "--agent", "muse", "--base-url", base], { cwd: dir }) });
});

test("a run whose session closes before its end is written is read until it is: its end and the message it did not take are said after Muse", { timeout: 60_000 }, async (t) => {
  const { seen, base } = await standIn(t, "muse");
  const { dir, env, saw } = setUp("stay");
  await saysRefusedAtClose({ seen, up: saw, start: () => cli(env, ["muse", "--agent", "muse", "--base-url", base], { cwd: dir }) });
});

test("a close that refuses the terminal (4403) is said by its reason alone, never with the command to attach again, exit 1", { timeout: 60_000 }, async (t) => {
  const { seen, base } = await standIn(t, "muse");
  const { dir, env, saw } = setUp("stay");
  const running = cli(env, ["muse", "--agent", "muse", "--base-url", base], { cwd: dir });
  await until(() => seen.reads > 0 && saw(), "the first read, and Muse on its run");
  // The stand-in's one close (seen.end) is a run's end: here it sends a refusal instead.
  const { close } = WebSocket.prototype;
  t.mock.method(WebSocket.prototype, "close", function () {
    close.call(this, 4403, "this terminal may not attach");
  });
  seen.end(0);
  const out = await running;
  assert.equal(out.code, 1, out.err);
  assert.ok(out.err.endsWith("agentrun muse: this terminal may not attach\n"), out.err);
  assert.doesNotMatch(out.err, /To attach again/);
});
