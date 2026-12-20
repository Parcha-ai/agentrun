// A person's `!command` in a Codex TUI attached to a regular Codex-harness run (runner/codex-run-front.ts userShell): run
// in the run's computer through the run's shell, held to a turn's checks first, told the client in Codex's notifications
// for one, and its record put into the run's thread, everything cut by the run's redactor. Codex's TUI leaves on an error
// answer to `thread/shellCommand`, so every way it does not run is said as its output.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { connect, createServer as createNetServer } from "node:net";
import { join } from "node:path";
import { test } from "node:test";
import { WebSocket } from "ws";
import { tuiConfig } from "../../agentrun/lib/codex.mjs";
import { findCodex } from "../../run-adapters-codex/dist/binary.js";
import { verifyCodexBinary } from "../../run-adapters-codex/dist/verify.js";
import { attachCheck, NO_COMPUTER, startRunFront } from "../dist/runner/codex-run-front.js";
import { runFolder } from "../dist/workspace/index.js";
import { streamingSandbox } from "./fixtures/streaming-sandbox.mjs";
import { stranger } from "./fixtures/stranger.mjs";
import { agent, scratch, serve, withEnv } from "./support.mjs";
import { hookServer } from "./trigger-support.mjs";

const { MESSAGE_CHECK_FLOOR } = await import("../dist/runner/presence.js");
const { RUNNER_STALE_MS } = await import("../dist/store/store.js");

/** Every live runner's row made to say a release at MESSAGE_CHECK_FLOOR, as the message check's own rows do: a test's
 *  runner says a dev build, which the check's floor holds every attach back from. */
async function runnersAtFloor(store) {
  for (let i = 0; ; i++) {
    const rows = await store.runners.live(RUNNER_STALE_MS);
    if (rows.length) {
      for (const row of rows) await store.runners.put({ ...row, version: MESSAGE_CHECK_FLOOR });
      return;
    }
    assert.ok(i < 600, "a runner says it is there");
    await new Promise((r) => setTimeout(r, 50));
  }
}
import { copyStandIn } from "../../run-adapters-codex/test/stand-in.mjs";

const SECRET = `held-${"value"}-7f3a9c`;
const redact = (text) => text.replaceAll(SECRET, "[redacted]");

/** A front on a session that answers every request it is sent and keeps each record put into its thread; `shell` (none:
 *  a run with no computer) and the door's `check` as a row gives them. `submit`: a turn's door, the row's own. */
async function front(t, { shell, check, submit = async () => {} } = {}) {
  const records = [];
  const reached = [];
  const interrupts = [];
  const opened = await startRunFront({
    session: {
      attach: (client) => ({ receive: (m) => (reached.push(m.method), client.send({ id: m.id, result: {} })), close: () => {} }),
      record: async (text) => void records.push(text),
    },
    door: { submit, interrupt: async () => void interrupts.push(Date.now()), ...(check ? { check } : {}) },
    listen: { bind: "127.0.0.1" },
    redact,
    ...(shell ? { shell } : {}),
  });
  t.after(() => opened.close());
  const ws = new WebSocket(`ws://127.0.0.1:${opened.port}`, { headers: { authorization: `Bearer ${opened.token}` } });
  t.after(() => ws.terminate());
  await new Promise((resolve, reject) => (ws.once("open", resolve), ws.once("error", reject)));
  const got = [];
  ws.on("message", (raw) => got.push(JSON.parse(String(raw))));
  let next = 0;
  const send = (method, params) => {
    const id = `c${++next}`;
    ws.send(JSON.stringify({ id, method, params }));
    return id;
  };
  return { opened, ws, got, send, records, reached, interrupts };
}

const until = async (check, what, ms = 10_000) => {
  for (const end = Date.now() + ms; Date.now() < end; await new Promise((r) => setTimeout(r, 20))) if (await check()) return;
  assert.fail(`timed out: ${what}`);
};
/** The notifications of the turn the front made for a command, in order, and its item's end. */
const commandTurn = (got) => {
  const started = got.find((m) => m.method === "turn/started");
  const turnId = started?.params.turn.id;
  const ofTurn = got.filter((m) => m.params?.turnId === turnId || m.params?.turn?.id === turnId);
  return { turnId, methods: ofTurn.map((m) => m.method), completed: got.find((m) => m.method === "item/completed")?.params.item, ended: got.find((m) => m.method === "turn/completed")?.params.turn };
};

test("a person's !command runs in the run's computer, is told the client as Codex tells one, and its record goes into the thread", async (t) => {
  const ran = [];
  const shell = { cwd: "/workspace", run: async (command, options) => (ran.push({ command, timeoutMs: options.timeoutMs }), { exitCode: 0, output: "bang-out\n", timedOut: false }) };
  const { got, send, records, reached } = await front(t, { shell, check: async (text) => text });
  const id = send("thread/shellCommand", { threadId: "th-1", command: "echo bang-out" });
  await until(() => got.some((m) => m.method === "turn/completed"), "the command's turn ends");
  assert.deepEqual(got[0], { id, result: {} }, "answered at once");
  assert.deepEqual(ran, [{ command: "echo bang-out", timeoutMs: 30 * 60_000 }]);
  const { methods, completed, ended } = commandTurn(got);
  assert.deepEqual(methods, ["turn/started", "item/started", "item/commandExecution/outputDelta", "item/completed", "turn/completed"]);
  assert.equal(completed.source, "userShell");
  assert.deepEqual([completed.status, completed.exitCode, completed.aggregatedOutput, completed.cwd, completed.command], ["completed", 0, "bang-out\n", "/workspace", "/bin/bash -lc 'echo bang-out'"]);
  assert.equal(ended.status, "completed");
  await until(() => records.length === 1, "the record");
  assert.match(records[0], /^<user_shell_command>\n<command>\necho bang-out\n<\/command>\n<result>\nExit code: 0\n[\s\S]*Output:\nbang-out\n/);
  assert.ok(!reached.includes("thread/shellCommand"), "the session never sees it: Codex would run it on the runner's own shell");
});

test("a held value the command prints is cut on the client's screen and in the thread's record", async (t) => {
  const shell = { cwd: "/workspace", run: async () => ({ exitCode: 0, output: `token ${SECRET}\n`, timedOut: false }) };
  const { got, send, records } = await front(t, { shell, check: async (text) => text });
  send("thread/shellCommand", { threadId: "th-1", command: `echo token ${SECRET}` });
  await until(() => records.length === 1, "the record");
  const all = JSON.stringify(got);
  assert.ok(!all.includes(SECRET) && !records[0].includes(SECRET), `a held value got out:\n${all}\n${records[0]}`);
  assert.equal(commandTurn(got).completed.aggregatedOutput, "token [redacted]\n");
  assert.match(records[0], /<command>\necho token \[redacted\]\n<\/command>[\s\S]*Output:\ntoken \[redacted\]\n/);
});

test("a run with no computer runs nothing and says so as the command's output: an answer, never an error, so the TUI stays", async (t) => {
  let checked = 0;
  const { got, send, records } = await front(t, { check: async (text) => ((checked += 1), text) });
  const id = send("thread/shellCommand", { threadId: "th-1", command: "ls" });
  await until(() => got.some((m) => m.method === "turn/completed"), "the command's turn ends");
  assert.deepEqual(got[0], { id, result: {} });
  const { completed } = commandTurn(got);
  assert.deepEqual([completed.status, completed.exitCode, completed.aggregatedOutput], ["failed", null, `${NO_COMPUTER}\n`]);
  assert.match(NO_COMPUTER, /no computer/);
  assert.equal(records.length, 0, "nothing ran: the model is told nothing");
  assert.equal(checked, 0);
});

// The message check (message-check.ts) on a served run whose launch hook's host answers each ask, the run's claim given a
// sandbox computer whose commands run for real in the run's folder (fixtures/streaming-sandbox.mjs): a command's text
// is asked about as an attach turn's is, and runs only once allowed.
for (const [where, more] of [["in the runner", {}], ["in a run's own process", { childRuns: {} }]]) {
  test(`${where}: a !command the message check's host refuses, or does not answer, never reaches the computer and is not recorded; one it allows runs`, { timeout: 240_000 }, async (t) => {
    const { mintSecret } = await import("../dist/standard-webhooks.js");
    const dir = await scratch(t);
    const standIn = join(dir, "codex-stand-in.mjs");
    await copyStandIn(standIn);
    withEnv(t, {
      AGENTRUN_SEAL_KEY: randomBytes(32).toString("base64"),
      AGENTRUN_CODEX_STANDIN: "1",
      // Every line app-server is sent, kept: the record of a command that ran goes to it (thread/inject_items).
      AGENTRUN_SERVE_CODEX_STANDIN: JSON.stringify({ command: process.execPath, args: [standIn], env: { FAKE_CODEX_MODEL: "remote", FAKE_CODEX_FRAMES: join(dir, "frames") }, attachGraceMs: 2_000 }),
      AGENT_MODEL_BASE_URL: "http://127.0.0.1:9",
      AGENT_MODEL: "gpt-test",
      AGENT_MODEL_API_KEY: GATEWAY_KEY,
      AGENT_MODEL_PRICE: "1,2,0.5",
    }, ["AGENTRUN_EXPERIMENTAL_CODEX_TUI"]);
    // The host refuses one command, never answers another (its ask cut at 1 s), and allows the rest.
    const hook = await hookServer(t, (res, sent) => {
      if (sent.kind !== "message_check") return void res.writeHead(200, { "content-type": "application/json" }).end("{}");
      if (sent.text === "touch unanswered-ran") return;
      const body = sent.text === "touch refused-ran" ? { verdict: "refuse", message: "Not here.", category: "abuse" } : { verdict: "allow" };
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(body));
    });
    const data = join(dir, "agents");
    const server = await serve(t, { faux: undefined, data, launchHook: { url: hook.url, secret: mintSecret(), bound: () => AbortSignal.timeout(1_000) }, messageCheck: true, computerForClaim: async (launch) => streamingSandbox(runFolder(data, launch.agentId, launch.runId)), accounts: true, openSetup: true, ...more });
    assert.equal((await server.api("POST", "/agents", agent("coder", { harness: "codex" }))).status, 201);
    // A key the run was started with: the run holds it, so a command naming it is cut of it before it is checked.
    const held = `sk-held-${randomBytes(30).toString("base64url")}`;
    const run = await server.api("POST", "/agents/coder/runs", { input: { content: "" }, model_key: held });
    assert.equal(run.status, 202, JSON.stringify(run.body));
    const id = run.body.run_id;
    const folder = runFolder(data, "coder", id);
    await until(async () => (await server.store.agentAttaches.of(id)).some((row) => row.cli === "codex"), "the session's front handed over", 60_000);
    // A runner of a build before the check's floor is live (a test's runner says a dev build): every attach is refused
    // 503, as for a turn, so no !command reaches a front at all.
    const early = await new Promise((resolve) => {
      const probe = new WebSocket(`${server.url.replace(/^http/, "ws")}/v2/runs/${id}/attach/codex`, { headers: { authorization: `Bearer ${server.token}` } });
      probe.once("open", () => (probe.close(), resolve(101)));
      probe.once("unexpected-response", (_req, res) => (res.resume(), resolve(res.statusCode)));
      probe.once("error", () => resolve(0));
    });
    assert.equal(early, 503, "below the floor, no attach");
    await runnersAtFloor(server.store);
    let ws;
    for (const end = Date.now() + 60_000; ; await new Promise((r) => setTimeout(r, 250))) {
      ws = new WebSocket(`${server.url.replace(/^http/, "ws")}/v2/runs/${id}/attach/codex`, { headers: { authorization: `Bearer ${server.token}` } });
      t.after(() => ws.terminate());
      const opened = await new Promise((resolve) => (ws.once("open", () => resolve(true)), ws.once("error", () => resolve(false)), ws.once("unexpected-response", () => resolve(false))));
      if (opened) break;
      if (Date.now() > end) assert.fail("the attach never opened");
    }
    const got = [];
    ws.on("message", (raw) => got.push(JSON.parse(String(raw))));
    let next = 0;
    const ask = (method, params) => ws.send(JSON.stringify({ id: `u${++next}`, method, params }));
    ask("initialize", { clientInfo: { name: "codex-tui" } });
    ask("thread/resume", { threadId: "any" });
    await until(() => got.some((m) => m.result?.thread?.id), "the thread open", 60_000);
    /** The command's item as it ended. */
    const shell = async (command) => {
      got.length = 0;
      ask("thread/shellCommand", { threadId: "any", command });
      await until(() => got.some((m) => m.method === "turn/completed"), `${command}'s turn ends`, 30_000);
      return got.find((m) => m.method === "item/completed").params.item;
    };
    const refused = await shell("touch refused-ran");
    assert.equal(refused.status, "failed");
    assert.match(refused.aggregatedOutput, /^agentrun: the command was not run: This message was not sent: Not here\./);
    const unanswered = await shell("touch unanswered-ran");
    assert.equal(unanswered.status, "failed");
    assert.match(unanswered.aggregatedOutput, /^agentrun: the command was not run: This message was not sent: the server's host could not check it .*Send it again\./);
    const allowed = await shell("touch allowed-ran && echo allowed");
    assert.deepEqual([allowed.status, allowed.exitCode, allowed.aggregatedOutput], ["completed", 0, "allowed\n"]);
    assert.deepEqual(["refused-ran", "unanswered-ran", "allowed-ran"].map((name) => existsSync(join(folder, name))), [false, false, true], "only the allowed command reached the computer");
    // What runs and what the thread is told ran is the text the host checked: cut once of the run's key, never the
    // person's words cut afresh, and never the key.
    const named = await shell(`echo held=${held}`);
    const asked = hook.got.filter(({ sent }) => sent.kind === "message_check");
    const checkedText = asked.at(-1).sent.text;
    assert.ok(checkedText.startsWith("echo held=") && !checkedText.includes(held), checkedText);
    assert.deepEqual([named.status, named.aggregatedOutput], ["completed", `${checkedText.slice("echo ".length)}\n`], "what ran is what was checked");
    assert.ok(!JSON.stringify(got).includes(held) && !asked.at(-1).body.toString("utf8").includes(held));
    asked.pop();
    assert.deepEqual(asked.map(({ sent }) => [sent.source, sent.run_id, sent.agent_id, sent.text]), [["attach", id, "coder", "touch refused-ran"], ["attach", id, "coder", "touch unanswered-ran"], ["attach", id, "coder", "touch allowed-ran && echo allowed"]]);
    for (const { sent } of asked) assert.match(sent.caller ?? "", /^token:/, "the person the server named at the attach");
    // The allowed command's record alone reaches the thread.
    await until(() => existsSync(join(dir, "frames")) && readFileSync(join(dir, "frames"), "utf8").includes("allowed-ran"), "the allowed command's record", 10_000);
    await until(() => readFileSync(join(dir, "frames"), "utf8").includes("echo held="), "the named command's record", 10_000);
    const records = readFileSync(join(dir, "frames"), "utf8").split("\n").filter((line) => line.includes("thread/inject_items") && line.includes("user_shell_command"));
    assert.equal(records.length, 2, records.join("\n"));
    assert.ok(records[0].includes("touch allowed-ran") && !records.some((line) => /refused-ran|unanswered-ran/.test(line)));
    assert.ok(records[1].includes(JSON.stringify(`<command>\n${checkedText}\n</command>`).slice(1, -1)) && !records[1].includes(held), "the record names the checked text");
  });
}

test("what runs and what the thread is told ran is the text the checks returned, never the client's words again", async (t) => {
  // A check that hands back other text than it was given (as attachCheck hands back the text cut of what the run holds):
  // that text alone is run and recorded, so nothing is cut afresh once the run's values may be gone.
  const ran = [];
  const shell = { cwd: "/workspace", run: async (command) => (ran.push(command), { exitCode: 0, output: "ok\n", timedOut: false }) };
  const { got, send, records } = await front(t, { shell, check: async (text) => text.replace("the-raw-words", "[cut]") });
  send("thread/shellCommand", { threadId: "th-1", command: "echo the-raw-words" });
  await until(() => records.length === 1, "the record");
  assert.deepEqual(ran, ["echo [cut]"], "run as checked");
  assert.match(records[0], /<command>\necho \[cut\]\n<\/command>/, "recorded as checked");
  assert.ok(!records[0].includes("the-raw-words"));
  assert.equal(commandTurn(got).completed.aggregatedOutput, "ok\n");
});

test("a !command whose person's proof does not hold for the run is not run and not recorded; one whose proof holds runs as theirs", async (t) => {
  const { openSqliteStore } = await import("../dist/store/index.js");
  const { callerProof } = await import("../dist/run-caller.js");
  const root = await scratch(t);
  const store = await openSqliteStore({ dataDir: root, role: "server" });
  t.after(() => store.close());
  await store.agents.create({ id: "coder", name: "Coder" }, { id: "rev-1", kind: "agentic", body: { instructions: "Answer.", harness: "codex" } });
  await store.runs.create({ id: "run-1", agentId: "coder", revisionId: "rev-1" }, { body: { input: { content: "" }, title: "t", place: { mode: "runner" }, harness: "codex" } });
  const sealKey = Buffer.alloc(32, 9);
  const ran = [];
  const records = [];
  const opened = await startRunFront({
    session: { attach: (client) => ({ receive: (m) => client.send({ id: m.id, result: {} }), close: () => {} }), record: async (text) => void records.push(text) },
    // The runner's door: the person as the client's attach handed them on, checked there (attachCheck, provenCaller).
    door: { submit: async () => {}, interrupt: async () => {}, check: (text, said) => attachCheck(store, sealKey, "run-1", text, async () => {}, said) },
    listen: { bind: "127.0.0.1" },
    redact,
    shell: { cwd: "/workspace", run: async (command) => (ran.push(command), { exitCode: 0, output: "ok\n", timedOut: false }) },
  });
  t.after(() => opened.close());
  const caller = "token:t1/user:alice";
  const shellAs = async (proof, command) => {
    const ws = new WebSocket(`ws://127.0.0.1:${opened.port}`, { headers: { authorization: `Bearer ${opened.token}`, "agentrun-caller": caller, "agentrun-caller-proof": proof } });
    t.after(() => ws.terminate());
    await new Promise((resolve, reject) => (ws.once("open", resolve), ws.once("error", reject)));
    const got = [];
    ws.on("message", (raw) => got.push(JSON.parse(String(raw))));
    ws.send(JSON.stringify({ id: "s1", method: "thread/shellCommand", params: { threadId: "th-1", command } }));
    await until(() => got.some((m) => m.method === "turn/completed"), `${command} ends`);
    return got.find((m) => m.method === "item/completed").params.item;
  };
  const forged = await shellAs(callerProof(sealKey, "run-other", caller), "touch forged");
  assert.equal(forged.status, "failed");
  assert.match(forged.aggregatedOutput, /^agentrun: the command was not run: .*did not name/);
  const proven = await shellAs(callerProof(sealKey, "run-1", caller), "touch proven");
  assert.equal(proven.status, "completed");
  assert.deepEqual(ran, ["touch proven"], "the forged one never ran");
  await until(() => records.length === 1, "the proven one's record");
  assert.ok(records[0].includes("touch proven") && !records.some((r) => r.includes("forged")));
});

test("while the run's turn works a command runs beside it, as a pane's did; a stop of the command's turn stops it alone", async (t) => {
  // The run's turn: taken by the door, never ending here.
  const submitted = [];
  let release;
  const shell = {
    cwd: "/workspace",
    run: (command, { signal }) => new Promise((resolve, reject) => {
      if (command === "echo now") return resolve({ exitCode: 0, output: "now\n", timedOut: false });
      release = () => resolve({ exitCode: 0, output: "late\n", timedOut: false });
      signal.addEventListener("abort", () => reject(new Error("aborted")));
    }),
  };
  const { got, send, interrupts } = await front(t, { shell, check: async (text) => text, submit: async (text) => void submitted.push(text) });
  send("turn/start", { threadId: "th-1", input: [{ type: "text", text: "work on it" }] });
  send("thread/shellCommand", { threadId: "th-1", command: "echo now" });
  await until(() => got.some((m) => m.method === "turn/completed"), "the command ends while the turn works");
  assert.equal(commandTurn(got).completed.aggregatedOutput, "now\n", "run at once, not queued behind the turn, not refused");
  got.length = 0;
  send("thread/shellCommand", { threadId: "th-1", command: "sleep 600" });
  await until(() => got.some((m) => m.method === "turn/started"), "the long command's turn");
  const { turnId } = commandTurn(got);
  const stopId = send("turn/interrupt", { threadId: "th-1", turnId });
  await until(() => got.some((m) => m.method === "turn/completed"), "the long command stopped");
  assert.deepEqual(got.find((m) => m.id === stopId), { id: stopId, result: {} });
  const { completed, ended } = commandTurn(got);
  assert.equal(ended.status, "interrupted");
  assert.equal(completed.aggregatedOutput, "[interrupted: the command was stopped in the box]\n");
  assert.equal(interrupts.length, 0, "the run's own turn is left to work");
  assert.equal(typeof release, "function");
});

test("a command is held to the checks a turn of the person's is before it runs (attachCheck): some text, a message's length, the run there, its harness offered; nothing is written", async (t) => {
  const { openSqliteStore } = await import("../dist/store/index.js");
  const { MAX_MESSAGE } = await import("../dist/routes/run-commands.js");
  const root = await scratch(t);
  const store = await openSqliteStore({ dataDir: root, role: "server" });
  t.after(() => store.close());
  await store.agents.create({ id: "coder", name: "Coder" }, { id: "rev-1", kind: "agentic", body: { instructions: "Answer.", harness: "codex" } });
  await store.runs.create({ id: "run-1", agentId: "coder", revisionId: "rev-1" }, { body: { input: { content: "" }, title: "t", place: { mode: "runner" }, harness: "codex" } });
  const sealKey = Buffer.alloc(32, 5);
  const asked = [];
  const offered = async (harness) => void asked.push(harness);
  const off = async (harness) => {
    throw new Error(`agentrun: the ${harness} harness is off on this server`);
  };
  const row = async () => JSON.stringify(await store.runs.get("run-1"));
  const before = await row();
  assert.ok(before.includes("run-1"));
  assert.equal(await attachCheck(store, sealKey, "run-1", "ls -la", offered), "ls -la", "the text to run, as checked");
  assert.deepEqual(asked, ["codex"], "its harness asked about, as a turn's is");
  // The person, taken only with the server's proof for this run.
  const { callerProof } = await import("../dist/run-caller.js");
  const caller = "token:t1/user:alice";
  assert.equal(await attachCheck(store, sealKey, "run-1", "ls", offered, { caller, proof: callerProof(sealKey, "run-1", caller) }), "ls");
  for (const said of [{ caller, proof: callerProof(sealKey, "run-other", caller) }, { caller, proof: "0".repeat(64) }, { caller: "token:t1/user:mallory", proof: callerProof(sealKey, "run-1", caller) }, { caller }]) {
    await assert.rejects(attachCheck(store, sealKey, "run-1", "ls", offered, said), /did not name/, JSON.stringify(said));
  }
  await assert.rejects(attachCheck(store, sealKey, "run-1", "ls", off), /harness is off/);
  await assert.rejects(attachCheck(store, sealKey, "run-1", "   ", offered), /needs some text/);
  await assert.rejects(attachCheck(store, sealKey, "run-1", "x".repeat(MAX_MESSAGE + 1), offered), /at most/);
  await assert.rejects(attachCheck(store, sealKey, "run-gone", "ls", offered), /gone/);
  assert.equal(await row(), before, "nothing written: a command is no message");
});

// The pinned Codex TUI on a served run whose claim has a sandbox computer (fixtures/streaming-sandbox.mjs: its commands
// run for real in the run's folder), attached through the attach route by a relay of the test's own on a unix socket (as
// the CLI's: a bearer put on the route's socket). No --cd: a remote TUI checks folder trust only with one. Needs tmux and
// the pinned Codex; with AGENTRUN_CODEX_REQUIRE_BINARY=1 (CI) it fails without them.
const pinned = verifyCodexBinary(findCodex());
let tmuxHere = false;
try {
  execFileSync("tmux", ["-V"], { stdio: "ignore" });
  tmuxHere = true;
} catch {}
const noTui = process.env.AGENTRUN_CODEX_REQUIRE_BINARY === "1" ? false : pinned instanceof Error ? pinned.message : !tmuxHere && "no tmux on this machine";
const GATEWAY_KEY = `not-a-secret-${"gateway"}`;
const SAY = { type: "message", role: "assistant", id: "msg_1", status: "completed", content: [{ type: "output_text", text: "Codex answered.", annotations: [] }] };
const USAGE = { input_tokens: 1000, input_tokens_details: { cached_tokens: 0 }, output_tokens: 100, output_tokens_details: { reasoning_tokens: 0 }, total_tokens: 1100 };
const said = (n) => [
  { type: "response.created", response: { id: `resp_${n}`, object: "response", status: "in_progress" } },
  { type: "response.output_item.added", output_index: 0, item: { ...SAY, status: "in_progress" } },
  { type: "response.output_text.delta", item_id: SAY.id, output_index: 0, content_index: 0, delta: SAY.content[0].text },
  { type: "response.output_item.done", output_index: 0, item: SAY },
  { type: "response.completed", response: { id: `resp_${n}`, object: "response", status: "completed", output: [SAY], usage: USAGE } },
].map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join("");

test("the pinned Codex TUI: a !command runs in the run's computer, its output on screen and a held value cut, the TUI stays up, and the model's next turn has its record", { timeout: 240_000, skip: noTui }, async (t) => {
  const bodies = [];
  const gw = createServer(async (req, res) => {
    if (stranger(req, res, { own: (path) => path.startsWith("/v1/") })) return;
    let body = "";
    for await (const chunk of req) body += chunk;
    bodies.push(body);
    res.writeHead(200, { "content-type": "text/event-stream" }).end(said(bodies.length));
  });
  await new Promise((resolve) => gw.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => gw.close(resolve)));
  // The runner holds the value by its environment (a key's name), as it holds a run's secrets.
  withEnv(t, { AGENTRUN_SEAL_KEY: randomBytes(32).toString("base64"), AGENT_MODEL_BASE_URL: `http://127.0.0.1:${gw.address().port}`, AGENT_MODEL: "gpt-test", AGENT_MODEL_API_KEY: GATEWAY_KEY, AGENT_MODEL_PRICE: "1,2,0.5" }, ["AGENTRUN_EXPERIMENTAL_CODEX_TUI", "AGENTRUN_CODEX_STANDIN", "AGENTRUN_SERVE_CODEX_STANDIN"]);
  const root = await scratch(t);
  const data = join(root, "agents");
  const { api, url, token } = await serve(t, { faux: undefined, data, envWith: { AGENTRUN_TEST_SHELL_TOKEN: SECRET }, computerForClaim: async (launch) => streamingSandbox(runFolder(data, launch.agentId, launch.runId)) });
  assert.equal((await api("POST", "/agents", agent("coder", { harness: "codex" }))).status, 201);
  const run = await api("POST", "/agents/coder/runs", { input: { content: "" } });
  assert.equal(run.status, 202, JSON.stringify(run.body));
  const id = run.body.run_id;

  // The relay, as the CLI's: each connection on the socket is one on the attach route, its upgrade sent there with the
  // bearer in place of anything of the caller's own.
  const sock = join(root, "codex.sock");
  const relay = createNetServer((local) => {
    let head = Buffer.alloc(0);
    const onData = (chunk) => {
      head = Buffer.concat([head, chunk]);
      const end = head.indexOf("\r\n\r\n");
      if (end < 0) return;
      local.off("data", onData);
      local.pause();
      const [, ...lines] = head.subarray(0, end).toString("latin1").split("\r\n");
      const kept = lines.filter((line) => !/^(host|authorization|origin|cookie):/i.test(line));
      const remote = connect(new URL(url).port, "127.0.0.1", () => {
        remote.write([`GET /v2/runs/${id}/attach/codex HTTP/1.1`, `Host: 127.0.0.1:${new URL(url).port}`, `Authorization: Bearer ${token}`, ...kept, "", ""].join("\r\n"));
        if (head.length > end + 4) remote.write(head.subarray(end + 4));
        remote.pipe(local);
        local.pipe(remote);
        local.resume();
      });
      const gone = () => (local.destroy(), remote.destroy());
      remote.on("error", gone).on("close", gone);
      local.on("error", gone).on("close", gone);
    };
    local.on("data", onData);
  });
  await new Promise((resolve) => relay.listen(sock, resolve));
  t.after(() => relay.close());
  // The route answers 404 until the run's session handed its front over: up once a handshake opens.
  const opens = () => new Promise((resolve) => {
    const probe = new WebSocket(`${url.replace(/^http/, "ws")}/v2/runs/${id}/attach/codex`, { headers: { authorization: `Bearer ${token}` } });
    probe.once("open", () => (probe.close(), resolve(true)));
    probe.once("unexpected-response", () => (probe.terminate(), resolve(false)));
    probe.once("error", () => resolve(false));
  });
  await until(opens, "the run's session up", 90_000);

  const home = join(root, "home");
  mkdirSync(home, { recursive: true });
  writeFileSync(join(home, "config.toml"), tuiConfig(undefined));
  const quote = (value) => `'${String(value).replaceAll("'", "'\\''")}'`;
  const script = join(root, "run.sh");
  writeFileSync(script, ["unset TMUX", `export CODEX_HOME=${quote(home)} TERM=xterm-256color`, `cd ${quote(root)}`, `${quote(pinned.path ?? findCodex().path)} --remote ${quote(`unix://${sock}`)} resume --last`, 'echo "CODEX-EXIT=$?"', "sleep 60", ""].join("\n"));
  const socket = `agentrun-ushell-${process.pid}-${randomBytes(4).toString("hex")}`;
  const tmux = (...rest) => execFileSync("tmux", ["-L", socket, "-f", "/dev/null", ...rest], { encoding: "utf8" });
  tmux("new-session", "-d", "-x", "160", "-y", "45", "-s", "t", `sh ${quote(script)}`);
  t.after(() => {
    try {
      tmux("kill-server");
    } catch {}
  });
  const capture = () => tmux("capture-pane", "-p", "-J", "-S", "-", "-t", "t");
  const screen = () => {
    const shown = capture();
    assert.doesNotMatch(shown, /CODEX-EXIT=|failed in TUI/, `the TUI left:\n${shown}`);
    assert.ok(!shown.includes(SECRET), `a held value on screen:\n${shown}`);
    return shown;
  };
  const shownOnFail = (error) => assert.fail(`${error.message}\n${capture()}`);
  const typed = async (text) => {
    tmux("send-keys", "-t", "t", "-l", text);
    // A `!` puts the composer in shell mode, its prompt the `!`.
    const prompt = text.startsWith("!") ? `! ${text.slice(1)}` : `› ${text}`;
    await until(() => screen().includes(prompt), `"${text}" in the composer`, 10_000).catch(shownOnFail);
    // Apart from the words: an Enter in the same burst is taken as a pasted newline (Codex's paste-burst detection).
    await new Promise((resolve) => setTimeout(resolve, 1_000));
    tmux("send-keys", "-t", "t", "Enter");
  };
  await until(() => /To get started/.test(screen()), "the TUI's thread open", 120_000).catch(shownOnFail);
  // Its output names the held value; the command does not (what the TUI typed is its own to show).
  await typed("!echo bang-out $(echo uryq-inyhr-7s3n9p | tr a-z n-za-m)");
  await until(() => screen().includes("bang-out [redacted]"), "the command's output on screen, the held value cut", 60_000).catch(shownOnFail);
  await new Promise((resolve) => setTimeout(resolve, 2_000));
  screen();
  await typed("what did that print");
  await until(() => (screen(), bodies.length >= 1), "the next turn reached the model", 120_000).catch(shownOnFail);
  await until(() => screen().includes(SAY.content[0].text), "the answer on screen", 60_000).catch(shownOnFail);
  const asked = bodies.join("\n");
  assert.ok(asked.includes("user_shell_command") && asked.includes("bang-out [redacted]"), "the model's next turn has the command's record, cut");
  assert.ok(!asked.includes(SECRET), "never the held value");
});
