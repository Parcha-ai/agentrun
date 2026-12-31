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
import { computerShell } from "../dist/runner/cli-run-spec.js";
import { ALTERED, attachCheck, NO_COMPUTER, startRunFront } from "../dist/runner/codex-run-front.js";
import { isMessageRow } from "../dist/timeline/index.js";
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

/** A front on a session that answers every request it is sent and keeps each record put into its thread, and each row it
 *  writes for the run's timeline (`rows`); `shell` (none: a run with no computer) and the door's `check` as a row gives
 *  them. `submit`: a turn's door, the row's own. */
async function front(t, { shellBudget, shell, check, wrote, submit = async () => {}, shellRow } = {}) {
  const records = [];
  const rows = [];
  const reached = [];
  const interrupts = [];
  const opened = await startRunFront({
    session: {
      attach: (client) => ({ receive: (m) => (reached.push(m.method), client.send({ id: m.id, result: {} })), close: () => {} }),
      record: async (text) => void records.push(text),
    },
    door: { submit, interrupt: async () => void interrupts.push(Date.now()), ...(check ? { check } : {}), ...(wrote ? { wrote } : {}) },
    listen: { bind: "127.0.0.1" },
    redact,
    shellBudget,
    ...(shell ? { shell } : {}),
    shellRow: shellRow ?? (async (row) => void rows.push(row)),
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
  return { opened, ws, got, send, records, rows, reached, interrupts };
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

import { codexCommands, shellBudgetTests } from "./fixtures/shell-budget.mjs";

shellBudgetTests("Codex on a run", async (t, { shellBudget, check, admit, run }) => {
  const client = await front(t, { shellBudget, check, shell: { cwd: "/workspace", maxMs: 1000, admit, run } });
  return codexCommands({ ...client, until }, () => [client.rows.length, client.records.length]);
});

test("Codex on a run reads the computer's ledger and a live raise before taking the bash quota", { timeout: 120_000 }, async t => {
  const { sendCommand } = await import("../dist/runner/commands.js");
  let paid;
  const { localFolderOf } = await import("../dist/workspace/local.js");
  const { folder, shell, server, id } = await servedShell(t, {
    runBody: { max_cost_usd: 1, tool_quotas: [{ tools: ["bash"], most: 1 }] },
    more: { computerForClaim: async (_launch, _store, deps) => {
      paid = deps.compute.ledger.paid;
      return streamingSandbox(localFolderOf(deps.workspace));
    } },
  });
  await paid.admit({ id: "time", name: "computer", tool: "compute", holdUsd: 1, basis: "time", hold: true });
  await paid.settle("time", 1);
  assert.match((await shell("touch before")).aggregatedOutput, /spending limit is used up/);
  assert.equal(existsSync(join(folder, "before")), false);
  const raise = await sendCommand(server.store, id, { kind: "raise", body: { capUsd: 2 } });
  await until(async () => (await server.store.commands(id, 0)).some(row => row.id === raise.id && row.takenAt !== null), "raise committed");
  assert.equal((await shell("touch after")).exitCode, 0);
  assert.ok(existsSync(join(folder, "after")));
});

test("a person's !command runs in the run's computer, is told the client as Codex tells one, and its record goes into the thread", async (t) => {
  const ran = [];
  const shell = { cwd: "/workspace", maxMs: 30 * 60_000, admit: async () => ({ release: () => {} }), run: async (command, options) => (ran.push({ command, timeoutMs: options.timeoutMs }), { exitCode: 0, output: "bang-out\n", timedOut: false }) };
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

test("before a person's !command's record goes into the thread the door is told whose it is, and with that refused the record goes nowhere and its person is told so", async (t) => {
  const { SHELL_NOT_READ } = await import("../dist/runner/codex-run-front.js");
  const shell = { cwd: "/workspace", maxMs: 1000, admit: async () => ({ release: () => {} }), run: async () => ({ exitCode: 0, output: "bang-out\n", timedOut: false }) };
  for (const fails of [false, true]) {
    let before;
    const { got, send, records } = await front(t, { shell, check: async (text) => text, wrote: async () => {
      before = records.length;
      if (fails) throw new Error("not now");
    } });
    send("thread/shellCommand", { threadId: "th-1", command: "echo bang-out" });
    await until(() => before !== undefined && got.some((m) => m.method === "turn/completed"), "the command's turn ends");
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.deepEqual([before, records.length, got.filter((m) => m.method === "warning" && m.params.message === SHELL_NOT_READ).length], fails ? [0, 0, 1] : [0, 1, 0]);
  }
});

test("a !command past its limit whose end is not known has the exit code \"unknown\" in its record, and is not said to be ended by a signal; one a signal is known to have ended keeps that signal's code", async (t) => {
  for (const [signal, words] of [[null, "unknown"], ["SIGKILL", "137"]]) {
    const hands = { maxExecS: 1800, exec: async () => ({ exitCode: null, signal, timedOut: true, stdout: "", stderr: "" }) };
    const shell = computerShell(hands, "/workspace", async () => ({ release: () => {} }), redact, () => []);
    const { send, records } = await front(t, { shell, check: async (text) => text });
    send("thread/shellCommand", { threadId: "th-1", command: "sleep 9999" });
    await until(() => records.length === 1, "the record");
    assert.equal(/\nExit code: (.*)\n/.exec(records[0])?.[1], words);
    assert.doesNotMatch(records[0], /ended by a signal/);
  }
});

test("a person's first !command on the run's timeline tells their client once, as Codex's warning line, that every reader of the run can see it; a second does not, and the line is in no record, row or turn", async (t) => {
  const { SHELL_TIMELINE_NOTICE } = await import("../dist/runner/codex-run-front.js");
  const shell = { cwd: "/workspace", maxMs: 30 * 60_000, admit: async () => ({ release: () => {} }), run: async () => ({ exitCode: 0, output: "bang-out\n", timedOut: false }) };
  const submitted = [];
  const { got, send, records, rows, reached } = await front(t, { shell, check: async (text) => text, submit: async (text) => void submitted.push(text) });
  const notices = () => got.filter((m) => m.method === "warning");
  send("thread/shellCommand", { threadId: "th-1", command: "echo one" });
  await until(() => rows.length === 1 && notices().length === 1, "the first command's row and its line");
  assert.deepEqual(notices()[0].params, { threadId: "th-1", message: SHELL_TIMELINE_NOTICE });
  assert.equal(notices()[0].id, undefined, "a notification, not an answer");
  send("thread/shellCommand", { threadId: "th-1", command: "echo two" });
  await until(() => rows.length === 2 && records.length === 2, "the second command's row and record");
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.equal(notices().length, 1, "told once");
  // The client's alone: not the thread (nothing the session was sent), not the model's record, not the timeline's rows,
  // not the run's messages.
  assert.ok(!reached.includes("warning"), "never sent to the session, so never in its thread");
  assert.ok(!records.some((one) => one.includes(SHELL_TIMELINE_NOTICE)), "not in the model's record");
  assert.ok(!JSON.stringify(rows).includes(SHELL_TIMELINE_NOTICE), "not on the timeline");
  assert.deepEqual(submitted, [], "not a message of the run's");
  const turns = got.filter((m) => m.method === "turn/started").length;
  assert.equal(turns, 2, "one turn for each command, none for the line");
});

test("a !command that is not on the run's timeline tells nothing: one refused, or whose row is not written; the first one that is, tells the line", async (t) => {
  const { SHELL_TIMELINE_NOTICE } = await import("../dist/runner/codex-run-front.js");
  let refuse = true;
  let failRow = false;
  const rows = [];
  const shell = { cwd: "/workspace", maxMs: 30 * 60_000, admit: async () => ({ release: () => {} }), run: async () => ({ exitCode: 0, output: "out\n", timedOut: false }) };
  const check = async (text) => (refuse ? Promise.reject(new Error("not this one")) : text);
  const { got, send, records } = await front(t, { shell, check, shellRow: async (row) => (failRow ? Promise.reject(new Error("journal refused")) : void rows.push(row)) });
  const notices = () => got.filter((m) => m.method === "warning");
  send("thread/shellCommand", { threadId: "th-1", command: "echo refused" });
  await until(() => got.filter((m) => m.method === "turn/completed").length === 1, "the refused command's turn ends");
  refuse = false;
  failRow = true;
  send("thread/shellCommand", { threadId: "th-1", command: "echo unwritten" });
  await until(() => records.length === 1, "the record of the command whose row failed");
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.deepEqual(notices(), [], "nothing on the timeline, nothing told");
  failRow = false;
  send("thread/shellCommand", { threadId: "th-1", command: "echo written" });
  await until(() => notices().length === 1, "the line, once a row is written");
  assert.equal(notices()[0].params.message, SHELL_TIMELINE_NOTICE);
  assert.equal(rows.length, 1);
});

test("a person whose client left before their !command's row landed is told at their next one, on the client they come back with, and once", async (t) => {
  const { SHELL_TIMELINE_NOTICE } = await import("../dist/runner/codex-run-front.js");
  let land;
  const landing = new Promise((resolve) => (land = resolve));
  let first = true;
  const rows = [];
  const shell = { cwd: "/workspace", maxMs: 30 * 60_000, admit: async () => ({ release: () => {} }), run: async () => ({ exitCode: 0, output: "out\n", timedOut: false }) };
  const { opened, ws, send } = await front(t, { shell, check: async (text) => text, shellRow: async (row) => {
    if (first) (first = false), await landing;
    rows.push(row);
  } });
  send("thread/shellCommand", { threadId: "th-1", command: "echo first" });
  // The client goes before the row lands: it is sent nothing more.
  await until(() => !first, "the first row waits");
  ws.close();
  await new Promise((resolve) => ws.once("close", resolve));
  land();
  await until(() => rows.length === 1, "the first row landed");
  // The person comes back on a new client.
  const again = new WebSocket(`ws://127.0.0.1:${opened.port}`, { headers: { authorization: `Bearer ${opened.token}` } });
  t.after(() => again.terminate());
  await new Promise((resolve, reject) => (again.once("open", resolve), again.once("error", reject)));
  const got = [];
  again.on("message", (raw) => got.push(JSON.parse(String(raw))));
  const ask = (command, n) => again.send(JSON.stringify({ id: `r${n}`, method: "thread/shellCommand", params: { threadId: "th-1", command } }));
  ask("echo second", 1);
  await until(() => rows.length === 2 && got.some((m) => m.method === "warning"), "told on the client they came back with");
  ask("echo third", 2);
  await until(() => rows.length === 3 && got.filter((m) => m.method === "turn/completed").length === 2, "the third command ends");
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.deepEqual(got.filter((m) => m.method === "warning").map((m) => m.params.message), [SHELL_TIMELINE_NOTICE], "once");
});

test("a held value the command prints is cut on the client's screen and in the thread's record", async (t) => {
  const shell = { cwd: "/workspace", maxMs: 30 * 60_000, admit: async () => ({ release: () => {} }), run: async () => ({ exitCode: 0, output: `token ${SECRET}\n`, timedOut: false }) };
  const { got, send, records } = await front(t, { shell, check: async (text) => text });
  send("thread/shellCommand", { threadId: "th-1", command: `echo token ${SECRET}` });
  await until(() => records.length === 1 && got.some((m) => m.method === "turn/completed"), "the record and the turn's end");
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
    const host = (sent) => (sent.text === "touch unanswered-ran" ? undefined : sent.text === "touch refused-ran" ? { verdict: "refuse", message: "Not here.", category: "abuse" } : { verdict: "allow" });
    const { id, folder, dir, hook, shell, got } = await servedShell(t, { host, bound: 1_000, more, envWith: { AGENTRUN_TEST_SHELL_TOKEN: SECRET } });
    const refused = await shell("touch refused-ran");
    assert.equal(refused.status, "failed");
    assert.match(refused.aggregatedOutput, /^agentrun: the command was not run: This message was not sent: Not here\./);
    const unanswered = await shell("touch unanswered-ran");
    assert.equal(unanswered.status, "failed");
    assert.match(unanswered.aggregatedOutput, /^agentrun: the command was not run: This message was not sent: the server's host could not check it .*Send it again\./);
    const allowed = await shell("touch allowed-ran && echo allowed");
    assert.deepEqual([allowed.status, allowed.exitCode, allowed.aggregatedOutput], ["completed", 0, "allowed\n"]);
    assert.deepEqual(["refused-ran", "unanswered-ran", "allowed-ran"].map((name) => existsSync(join(folder, name))), [false, false, true], "only the allowed command reached the computer");
    const asked = hook.got.filter(({ sent }) => sent.kind === "message_check");
    // A command naming a value the runner holds (its environment's): the host is asked about it cut of the value, and
    // since the cut changed it, it is never run (a placeholder is live shell) nor recorded. A run's own process holds no
    // value of its runner's environment, as for a typed turn, so this part is the runner's.
    if (!more.childRuns) {
      const named = await shell(`touch named-ran; echo held=${SECRET}`);
      asked.push(...hook.got.filter(({ sent }) => sent.kind === "message_check").slice(asked.length));
      const checkedText = asked.at(-1).sent.text;
      assert.ok(checkedText.startsWith("touch named-ran; echo held=") && !checkedText.includes(SECRET), checkedText);
      assert.deepEqual([named.status, named.aggregatedOutput], ["failed", `${ALTERED}\n`]);
      assert.equal(existsSync(join(folder, "named-ran")), false, "never run");
      assert.ok(!JSON.stringify(got).includes(SECRET) && !asked.at(-1).body.toString("utf8").includes(SECRET));
      asked.pop();
    }
    assert.deepEqual(asked.map(({ sent }) => [sent.source, sent.run_id, sent.agent_id, sent.text]), [["attach", id, "coder", "touch refused-ran"], ["attach", id, "coder", "touch unanswered-ran"], ["attach", id, "coder", "touch allowed-ran && echo allowed"]]);
    for (const { sent } of asked) assert.match(sent.caller ?? "", /^token:/, "the person the server named at the attach");
    // The allowed command's record alone reaches the thread.
    await until(() => existsSync(join(dir, "frames")) && readFileSync(join(dir, "frames"), "utf8").includes("allowed-ran"), "the allowed command's record", 10_000);
    await new Promise((r) => setTimeout(r, 500));
    const records = readFileSync(join(dir, "frames"), "utf8").split("\n").filter((line) => line.includes("thread/inject_items") && line.includes("user_shell_command"));
    assert.equal(records.length, 1, records.join("\n"));
    assert.ok(records[0].includes("touch allowed-ran") && !records.some((line) => /refused-ran|unanswered-ran|named-ran/.test(line)));
    if (!more.childRuns) assert.ok(!readFileSync(join(dir, "frames"), "utf8").includes(SECRET));
  });
}

test("a command the run's cut changed is never run: refused in words, shown only as cut, never recorded; an unchanged one runs as checked", async (t) => {
  // A check that hands back other text than it was given, as attachCheck hands back the text cut of what the run holds:
  // a placeholder in it would be live shell, so it is not run, and the client's raw words are never shown at its end.
  const ran = [];
  const shell = { cwd: "/workspace", maxMs: 30 * 60_000, admit: async () => ({ release: () => {} }), run: async (command) => (ran.push(command), { exitCode: 0, output: "ok\n", timedOut: false }) };
  const { got, send, records } = await front(t, { shell, check: async (text) => text.replace("the-raw-words", "[redacted]") });
  send("thread/shellCommand", { threadId: "th-1", command: "rm -fv the-raw-words" });
  await until(() => got.some((m) => m.method === "turn/completed"), "the refused command's turn");
  const refused = commandTurn(got).completed;
  assert.deepEqual([refused.status, refused.aggregatedOutput], ["failed", `${ALTERED}\n`]);
  assert.equal(refused.command, "/bin/bash -lc 'rm -fv [redacted]'", "shown as cut");
  assert.deepEqual(ran, [], "never run");
  got.length = 0;
  send("thread/shellCommand", { threadId: "th-1", command: "echo plain" });
  await until(() => records.length === 1, "the plain command's record");
  assert.deepEqual(ran, ["echo plain"]);
  assert.match(records[0], /<command>\necho plain\n<\/command>/);
});

test("the run's gate decides each command after its checks: a deny, an ask or anything but a plain allow runs nothing and says why; a door with no check runs nothing", async (t) => {
  for (const [answer, said] of [[undefined, null], ["agentrun: the command was not run: bash is denied here", /bash is denied here/], ["agentrun: the command was not run: this run's bash asks for approval first", /asks for approval/]]) {
    const ran = [];
    const admitted = [];
    const shell = { cwd: "/workspace", maxMs: 600_000, admit: async (command) => (admitted.push(command), answer === undefined ? { release: () => {} } : { refused: answer }), run: async (command) => (ran.push(command), { exitCode: 0, output: "ok\n", timedOut: false }) };
    const { got, send } = await front(t, { shell, check: async (text) => text });
    send("thread/shellCommand", { threadId: "th-1", command: "touch gated" });
    await until(() => got.some((m) => m.method === "turn/completed"), "the turn");
    assert.deepEqual(admitted, ["touch gated"], "the gate asked about the command as checked");
    const item = commandTurn(got).completed;
    if (said === null) assert.deepEqual([ran, item.status], [["touch gated"], "completed"]);
    else assert.deepEqual([ran.length, item.status, said.test(item.aggregatedOutput)], [0, "failed", true]);
  }
  // No check on the door: fail closed.
  const ran = [];
  const shell = { cwd: "/workspace", maxMs: 600_000, admit: async () => ({ release: () => {} }), run: async (command) => (ran.push(command), { exitCode: 0, output: "", timedOut: false }) };
  const { got, send } = await front(t, { shell });
  send("thread/shellCommand", { threadId: "th-1", command: "touch unchecked" });
  await until(() => got.some((m) => m.method === "turn/completed"), "the turn");
  assert.deepEqual(ran, []);
  assert.match(commandTurn(got).completed.aggregatedOutput, /checks no command/);
});

test("a command with no id, a null or an object id never runs; only a time and a signal reach the shell; the time is cut at the computer's bound and said so", async (t) => {
  const ran = [];
  const shell = { cwd: "/workspace", maxMs: 600_000, admit: async () => ({ release: () => {} }), run: async (command, options) => (ran.push({ command, options }), { exitCode: command === "slow" ? null : 0, output: "", timedOut: command === "slow" }) };
  const { got, ws, send } = await front(t, { shell, check: async (text) => text });
  ws.send(JSON.stringify({ id: null, method: "thread/shellCommand", params: { threadId: "th", command: "a" } }));
  ws.send(JSON.stringify({ id: { o: 1 }, method: "thread/shellCommand", params: { threadId: "th", command: "b" } }));
  ws.send(JSON.stringify({ method: "thread/shellCommand", params: { threadId: "th", command: "c" } }));
  await until(() => got.filter((m) => m.error?.code === -32600).length === 2, "two refusals");
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(ran.length, 0);
  // One at a time (a client runs at most four at once).
  for (const timeoutMs of [1e12, Infinity, -5, 0, "9999999", null, 1_000]) {
    const before = ran.length;
    send("thread/shellCommand", { threadId: "th", command: `t ${timeoutMs}`, timeoutMs, cwd: "/etc", env: { X: "1" }, sandboxPolicy: { type: "dangerFullAccess" } });
    await until(() => ran.length === before + 1, `t ${timeoutMs} ran`);
  }
  for (const { command, options } of ran) {
    assert.deepEqual(Object.keys(options).sort(), ["signal", "timeoutMs"], "only a time and a signal reach the shell");
    assert.ok(options.timeoutMs > 0 && options.timeoutMs <= 600_000, `${command}: ${options.timeoutMs}`);
  }
  assert.equal(ran.find((r) => r.command === "t 1000").options.timeoutMs, 1_000);
  assert.equal(ran.find((r) => r.command === "t 1000000000000").options.timeoutMs, 600_000, "cut at the computer's bound, not 30 minutes");
  got.length = 0;
  send("thread/shellCommand", { threadId: "th", command: "slow" });
  await until(() => got.some((m) => m.method === "turn/completed"), "the slow command's turn");
  assert.match(commandTurn(got).completed.aggregatedOutput, /\[timed out after 600 s\]/, "the timeout said is the one that cut it");
});

test("a command's exec runs inside a call's booking, as the model's tool calls do, so a run's sandbox not made yet is made by the first !command", async () => {
  const { computerShell } = await import("../dist/runner/cli-run-spec.js");
  const { inToolCall } = await import("../dist/paid-calls.js");
  const { NO_COMPUTER_YET } = await import("../dist/workspace/computer-for-claim.js");
  // A lazy sandbox's hands: made only inside a tool call, as computer-for-claim.ts makes the first one.
  const seen = [];
  const hands = {
    maxExecS: 600,
    exec: async (command, options) => {
      seen.push(inToolCall());
      if (!inToolCall()) throw new Error(NO_COMPUTER_YET);
      options.onOutput?.({ stream: "stdout", data: "made\n" });
      return { exitCode: 0, signal: null, timedOut: false };
    },
  };
  const shell = computerShell(hands, "/workspace", async () => ({ release: () => {} }), (text) => text, () => []);
  const done = await shell.run("echo made", { timeoutMs: 5_000, signal: new AbortController().signal });
  assert.deepEqual(seen, [true], "inside a call's booking");
  assert.deepEqual(done, { exitCode: 0, output: "made\n", timedOut: false });
});

test("output is cut by the redactor before its cap and the record's cut: a held value across either cut leaves no part of it", async (t) => {
  const { keptOutput, RECORD_CAP } = { ...(await import("../dist/runner/codex-run-front.js")), RECORD_CAP: 10_000 };
  // At the 1 MiB cap: a held value that begins before the cut is read whole and cut whole, never its first characters.
  for (const at of [-3, -10, -SECRET.length + 1, 0, 1]) {
    const raw = `${"x".repeat(1_000 + at)}${SECRET}${"y".repeat(50)}`;
    const kept = keptOutput(raw, 1_000, 64, redact);
    assert.ok(!kept.text.includes(SECRET.slice(0, 5)), `${at}: ${kept.text.slice(-30)}`);
    assert.equal(kept.cut, true);
  }
  // At the record's cut (10,000 characters of output for the model): redacted first.
  const shell = { cwd: "/workspace", maxMs: 600_000, admit: async () => ({ release: () => {} }), run: async () => ({ exitCode: 0, output: `${"x".repeat(RECORD_CAP - 4)}${SECRET}tail\n`, timedOut: false }) };
  const { send, records } = await front(t, { shell, check: async (text) => text });
  send("thread/shellCommand", { threadId: "th-1", command: "cat big" });
  await until(() => records.length === 1, "the record");
  assert.ok(!records[0].includes(SECRET.slice(0, 4)), records[0].slice(RECORD_CAP - 20, RECORD_CAP + 40));
});

test("an admitted command whose exec fails or is stopped gives its quota slot back; one that ran to its end keeps it", async (t) => {
  const released = [];
  const shell = {
    cwd: "/workspace",
    maxMs: 600_000,
    admit: async (command) => ({ release: () => released.push(command) }),
    run: (command, { signal }) => new Promise((resolve, reject) => {
      if (command === "fails") return reject(new Error("the box went"));
      if (command === "ends") return resolve({ exitCode: 1, output: "no\n", timedOut: false });
      signal.addEventListener("abort", () => reject(new Error("stopped")));
    }),
  };
  const { got, send } = await front(t, { shell, check: async (text) => text });
  for (const command of ["fails", "ends"]) {
    got.length = 0;
    send("thread/shellCommand", { threadId: "th-1", command });
    await until(() => got.some((m) => m.method === "turn/completed"), `${command} ends`);
  }
  got.length = 0;
  send("thread/shellCommand", { threadId: "th-1", command: "hangs" });
  await until(() => got.some((m) => m.method === "turn/started"), "the hanging one's turn");
  send("turn/interrupt", { threadId: "th-1", turnId: commandTurn(got).turnId });
  await until(() => got.some((m) => m.method === "turn/completed"), "the hanging one stopped");
  assert.deepEqual(released, ["fails", "hangs"]);
});

test("a client runs at most four !commands at once: the fifth is refused in words and runs nothing, and one more runs once one ends", async (t) => {
  const { USER_SHELLS_MAX } = await import("../dist/runner/codex-run-front.js");
  assert.equal(USER_SHELLS_MAX, 4);
  const ran = [];
  const ends = [];
  const shell = { cwd: "/workspace", maxMs: 600_000, admit: async () => ({ release: () => {} }), run: (command) => new Promise((resolve) => (ran.push(command), ends.push(() => resolve({ exitCode: 0, output: "", timedOut: false })))) };
  const { got, send } = await front(t, { shell, check: async (text) => text });
  for (let i = 1; i <= 4; i++) send("thread/shellCommand", { threadId: "th-1", command: `long ${i}` });
  await until(() => ran.length === 4, "four running");
  send("thread/shellCommand", { threadId: "th-1", command: "fifth" });
  await until(() => got.some((m) => m.method === "item/completed" && m.params.item.commandActions[0].command === "fifth"), "the fifth refused");
  const fifth = got.find((m) => m.method === "item/completed" && m.params.item.commandActions[0].command === "fifth").params.item;
  assert.match(fifth.aggregatedOutput, /at most 4 ! commands run at once/);
  assert.equal(ran.includes("fifth"), false);
  ends.shift()();
  await until(() => got.filter((m) => m.method === "turn/completed").length >= 2, "one ended");
  send("thread/shellCommand", { threadId: "th-1", command: "after" });
  await until(() => ran.includes("after"), "one more runs once one ended");
  for (const end of ends) end();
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
    shell: { cwd: "/workspace", maxMs: 30 * 60_000, admit: async () => ({ release: () => {} }), run: async (command) => (ran.push(command), { exitCode: 0, output: "ok\n", timedOut: false }) },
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
    maxMs: 30 * 60_000,
    admit: async () => ({ release: () => {} }),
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

test("a !command's frames take the client's rules: redacted, and the session's folder named /workspace in whole frames only, never in its streamed piece", async (t) => {
  const FOLDER = "/srv/runner/sessions/s-1";
  const opened = await startRunFront({
    session: {
      attach: (client) => ({ receive: (m) => client.send(m.method === "thread/start" ? { id: m.id, result: { thread: { id: "th-1", cwd: FOLDER } } } : { id: m.id, result: {} }), close: () => {} }),
      record: async () => {},
    },
    door: { submit: async () => {}, interrupt: async () => {}, check: async (text) => text },
    listen: { bind: "127.0.0.1" },
    redact,
    shell: { cwd: "/workspace", maxMs: 600_000, admit: async () => ({ release: () => {} }), run: async () => ({ exitCode: 0, output: `${FOLDER}/notes.txt ${SECRET}\n`, timedOut: false }) },
  });
  t.after(() => opened.close());
  const ws = new WebSocket(`ws://127.0.0.1:${opened.port}`, { headers: { authorization: `Bearer ${opened.token}` } });
  t.after(() => ws.terminate());
  await new Promise((resolve, reject) => (ws.once("open", resolve), ws.once("error", reject)));
  const got = [];
  ws.on("message", (raw) => got.push(JSON.parse(String(raw))));
  ws.send(JSON.stringify({ id: "c1", method: "thread/start", params: {} }));
  await until(() => got.some((m) => m.id === "c1"), "the thread's answer");
  assert.equal(got.find((m) => m.id === "c1").result.thread.cwd, "/workspace", "the session's folder learned and shown as the run's");
  ws.send(JSON.stringify({ id: "c2", method: "thread/shellCommand", params: { threadId: "th-1", command: "ls" } }));
  await until(() => got.some((m) => m.method === "turn/completed"), "the command's turn ends");
  const delta = got.find((m) => m.method === "item/commandExecution/outputDelta").params.delta;
  assert.equal(delta, `${FOLDER}/notes.txt [redacted]\n`, "the streamed piece: redacted, never rewritten");
  assert.equal(commandTurn(got).completed.aggregatedOutput, "/workspace/notes.txt [redacted]\n", "the item's end: redacted and rewritten as one frame");
  assert.ok(!JSON.stringify(got).includes(SECRET));
});

test("an archived run, or a run of an archived agent, runs no !command, as it takes no message; unarchived, one runs again", async (t) => {
  const { openSqliteStore } = await import("../dist/store/index.js");
  const root = await scratch(t);
  const store = await openSqliteStore({ dataDir: root, role: "server" });
  t.after(() => store.close());
  await store.agents.create({ id: "coder", name: "Coder" }, { id: "rev-1", kind: "agentic", body: { instructions: "Answer.", harness: "codex" } });
  await store.runs.create({ id: "run-1", agentId: "coder", revisionId: "rev-1" }, { body: { input: { content: "" }, title: "t", place: { mode: "runner" }, harness: "codex" } });
  const sealKey = Buffer.alloc(32, 5);
  const offered = async () => {};
  assert.equal(await attachCheck(store, sealKey, "run-1", "touch x", offered), "touch x");
  await store.runs.archive("run-1", true);
  await assert.rejects(attachCheck(store, sealKey, "run-1", "touch x", offered), /This run is archived/);
  await store.runs.archive("run-1", false);
  await store.agents.archive("coder", true);
  await assert.rejects(attachCheck(store, sealKey, "run-1", "touch x", offered), /This run's agent is archived/);
  await store.agents.archive("coder", false);
  assert.equal(await attachCheck(store, sealKey, "run-1", "touch x", offered), "touch x");
  // Through a front: the refusal is the command's output, and nothing runs or is recorded.
  await store.runs.archive("run-1", true);
  const ran = [];
  const shell = { cwd: "/workspace", maxMs: 600_000, admit: async () => ({ release: () => {} }), run: async (command) => (ran.push(command), { exitCode: 0, output: "", timedOut: false }) };
  const { send, got, records } = await front(t, { shell, check: (text) => attachCheck(store, sealKey, "run-1", text, offered) });
  send("thread/shellCommand", { threadId: "th-1", command: "touch x" });
  await until(() => got.some((m) => m.method === "turn/completed"), "the command's turn ends");
  assert.match(commandTurn(got).completed.aggregatedOutput, /not run: This run is archived/);
  assert.deepEqual(ran, []);
  assert.deepEqual(records, []);
});

test("a cancelled run runs no !command, as it takes no message: refused before its end is written, nothing runs or is recorded", async (t) => {
  const { openSqliteStore } = await import("../dist/store/index.js");
  const root = await scratch(t);
  const store = await openSqliteStore({ dataDir: root, role: "server" });
  t.after(() => store.close());
  await store.agents.create({ id: "coder", name: "Coder" }, { id: "rev-1", kind: "agentic", body: { instructions: "Answer.", harness: "codex" } });
  await store.runs.create({ id: "run-1", agentId: "coder", revisionId: "rev-1" }, { body: { input: { content: "" }, title: "t", place: { mode: "runner" }, harness: "codex" } });
  const sealKey = Buffer.alloc(32, 5);
  const offered = async () => {};
  assert.equal(await attachCheck(store, sealKey, "run-1", "touch x", offered), "touch x");
  // The cancel saved, the run's end not written yet: the front is still up.
  await store.command("run-1", { kind: "cancel", body: {} });
  await assert.rejects(attachCheck(store, sealKey, "run-1", "touch x", offered), /This run was cancelled/);
  const ran = [];
  const shell = { cwd: "/workspace", maxMs: 600_000, admit: async () => ({ release: () => {} }), run: async (command) => (ran.push(command), { exitCode: 0, output: "", timedOut: false }) };
  const { send, got, records } = await front(t, { shell, check: (text) => attachCheck(store, sealKey, "run-1", text, offered) });
  send("thread/shellCommand", { threadId: "th-1", command: "touch x" });
  await until(() => got.some((m) => m.method === "turn/completed"), "the command's turn ends");
  assert.match(commandTurn(got).completed.aggregatedOutput, /not run: This run was cancelled/);
  assert.deepEqual(ran, []);
  assert.deepEqual(records, []);
});

test("a check's refusal is redacted before its words are cut: a held value across the cut leaves no part of it, nor a part of its mark", async (t) => {
  for (const at of [490, 495, 499]) {
    const words = `agentrun: ${"w".repeat(at)}${SECRET} after`;
    const ran = [];
    const shell = { cwd: "/workspace", maxMs: 600_000, admit: async () => ({ release: () => {} }), run: async (command) => (ran.push(command), { exitCode: 0, output: "", timedOut: false }) };
    const { send, got } = await front(t, { shell, check: async () => { throw new Error(words); } });
    send("thread/shellCommand", { threadId: "th-1", command: "ls" });
    await until(() => got.some((m) => m.method === "turn/completed"), "the command's turn ends");
    const output = commandTurn(got).completed.aggregatedOutput;
    assert.ok(!output.includes(SECRET.slice(0, 4)), `${at}: ${output.slice(-40)}`);
    const said = output.replace(/^agentrun: the command was not run: /, "").trimEnd();
    assert.ok(said === `${"w".repeat(at)}[redacted]` || said === "w".repeat(at), `${at}: ${said.slice(-30)}`);
    assert.ok(said.length <= 500, `${at}: ${said.length}`);
    assert.deepEqual(ran, []);
  }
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
  const { url, token, store } = await serve(t, { faux: undefined, data, envWith: { AGENTRUN_TEST_SHELL_TOKEN: SECRET }, computerForClaim: async (launch) => streamingSandbox(runFolder(data, launch.agentId, launch.runId)) });
  // Granted bash on the runner's place, its claim handed the sandbox (a start's own check asks a server box for bash).
  await store.agents.create({ id: "coder", name: "coder" }, { id: "rev-tui", kind: "agentic", body: { instructions: "Answer.", harness: "codex", tools: ["bash"] } });
  const id = `run-tui-${randomBytes(4).toString("hex")}`;
  await store.runs.create({ id, agentId: "coder", revisionId: "rev-tui" }, { body: { input: { content: "" }, title: "t", place: { mode: "runner" }, harness: "codex", model: { provider: "agent-model", modelId: "gpt-test" }, caller: "token:default" } });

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
  await until(() => /To get started|Ask Codex to do anything/.test(screen()), "the TUI's thread open", 120_000).catch(shownOnFail);
  // Its output names the held value; the command does not (what the TUI typed is its own to show).
  await typed("!echo bang-out $(echo uryq-inyhr-7s3n9p | tr a-z n-za-m)");
  await until(() => screen().includes("bang-out [redacted]"), "the command's output on screen, the held value cut", 60_000).catch(shownOnFail);
  // The TUI is told, once, that the command is on the run's timeline: Codex 0.174 shows an app-server `warning` as its
  // footer's count, its words in the Warnings view (F2). A second command adds none.
  const noticed = "anyone who can read this run can see";
  await until(() => screen().includes("⚠ 1 warning"), "the warning's count in the footer", 30_000).catch(shownOnFail);
  await typed("!echo second-bang");
  await until(() => screen().includes("second-bang"), "the second command's output on screen", 60_000).catch(shownOnFail);
  await new Promise((resolve) => setTimeout(resolve, 2_000));
  assert.ok(screen().includes("⚠ 1 warning") && !/⚠ \d+ warnings/.test(screen()), "still one warning");
  tmux("send-keys", "-t", "t", "F2");
  await until(() => screen().includes(noticed), "its words in the Warnings view", 10_000).catch(shownOnFail);
  assert.match(screen(), /Warnings · 1 of 1/, "one warning");
  tmux("send-keys", "-t", "t", "Escape");
  await new Promise((resolve) => setTimeout(resolve, 1_000));
  await typed("what did that print");
  await until(() => (screen(), bodies.length >= 1), "the next turn reached the model", 120_000).catch(shownOnFail);
  await until(() => screen().includes(SAY.content[0].text), "the answer on screen", 60_000).catch(shownOnFail);
  const asked = bodies.join("\n");
  assert.ok(asked.includes("user_shell_command") && asked.includes("bang-out [redacted]"), "the model's next turn has the command's record, cut");
  assert.ok(!asked.includes(noticed), "never the timeline line: it is the client's alone");
  assert.ok(!asked.includes(SECRET), "never the held value");
});

// A served Codex run (the stand-in app-server, a sandbox computer whose commands run for real in the run's folder, the
// message check on and allowing), its TUI attached: what a person's `!command` does under the agent's tool settings.
async function servedShell(t, { body = { tools: ["bash"] }, runBody = {}, computer = true, more = {}, envWith, host = () => ({ verdict: "allow" }), bound = 2_000 } = {}) {
  const { mintSecret } = await import("../dist/standard-webhooks.js");
  const dir = await scratch(t);
  const standIn = join(dir, "codex-stand-in.mjs");
  await copyStandIn(standIn);
  withEnv(t, {
    AGENTRUN_SEAL_KEY: randomBytes(32).toString("base64"),
    AGENTRUN_CODEX_STANDIN: "1",
    AGENTRUN_SERVE_CODEX_STANDIN: JSON.stringify({ command: process.execPath, args: [standIn], env: { FAKE_CODEX_MODEL: "remote", FAKE_CODEX_FRAMES: join(dir, "frames") }, attachGraceMs: 2_000 }),
    AGENT_MODEL_BASE_URL: "http://127.0.0.1:9",
    AGENT_MODEL: "gpt-test",
    AGENT_MODEL_API_KEY: GATEWAY_KEY,
    AGENT_MODEL_PRICE: "1,2,0.5",
  }, ["AGENTRUN_EXPERIMENTAL_CODEX_TUI"]);
  // The host answers each message check with `host(sent)`, or not at all (undefined: its ask cut at `bound`).
  const hook = await hookServer(t, (res, sent) => {
    if (sent.kind !== "message_check") return void res.writeHead(200, { "content-type": "application/json" }).end("{}");
    const said = host(sent);
    if (said !== undefined) res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(said));
  });
  const data = join(dir, "agents");
  const server = await serve(t, { faux: undefined, data, launchHook: { url: hook.url, secret: mintSecret(), bound: () => AbortSignal.timeout(bound) }, messageCheck: true, ...(envWith ? { envWith } : {}), ...(computer ? { computerForClaim: async (launch) => streamingSandbox(runFolder(data, launch.agentId, launch.runId)) } : {}), ...more });
  // Its revision and run written as the store keeps them (a start's own check asks a server box for bash, which a test
  // server has none of): on the runner's place, its claim handed the test's sandbox, so bash runs in that computer.
  await server.store.agents.create({ id: "coder", name: "coder" }, { id: "rev-ushell", kind: "agentic", body: { instructions: "Answer.", harness: "codex", ...body } });
  const id = `run-ushell-${randomBytes(4).toString("hex")}`;
  await server.store.runs.create({ id, agentId: "coder", revisionId: "rev-ushell" }, { body: { input: { content: "" }, title: "t", place: { mode: "runner" }, harness: "codex", model: { provider: "agent-model", modelId: "gpt-test" }, caller: "token:default", ...runBody } });
  const folder = runFolder(data, "coder", id);
  await until(async () => (await server.store.agentAttaches.of(id)).some((row) => row.cli === "codex"), "the session's front handed over", 60_000).catch(async (error) => assert.fail(`${error.message}: ${JSON.stringify((await server.api("GET", `/runs/${id}`)).body).slice(0, 1500)}`));
  // A runner of a build before the check's floor is live (a test's runner says a dev build): every attach is refused 503,
  // as for a turn, so no !command reaches a front at all.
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
  const ask = (method, params) => ws.send(JSON.stringify({ id: `s${++next}`, method, params }));
  ask("initialize", { clientInfo: { name: "codex-tui" } });
  ask("thread/resume", { threadId: "any" });
  await until(() => got.some((m) => m.result?.thread?.id), "the thread open", 60_000);
  const shell = async (command) => {
    got.length = 0;
    ask("thread/shellCommand", { threadId: "any", command });
    await until(() => got.some((m) => m.method === "turn/completed"), `${command}'s turn ends`, 30_000);
    return got.find((m) => m.method === "item/completed").params.item;
  };
  return { id, folder, dir, hook, shell, got, ask, server };
}

for (const [name, body, said] of [
  ["no bash granted (tools: [])", { tools: [] }, /no computer with bash granted/],
  ["bash denied in the agent's tool settings", { tools: ["bash"], toolSettings: { bash: { permission: "deny" } } }, /not run/],
  ["bash under the read-only policy", { tools: ["bash"], toolSettings: { bash: { policy: "read-only" } } }, /not run/],
  ["bash asks first (approval)", { tools: ["bash"], toolSettings: { bash: { permission: "ask" } } }, /not run/],
]) {
  test(`${name}: a person's !command goes through the run's gate as the model's bash does, and does not run`, { timeout: 240_000 }, async (t) => {
    const { folder, shell } = await servedShell(t, { body });
    const item = await shell("touch gate-ran && echo wrote");
    assert.equal(item.status, "failed", JSON.stringify(item));
    assert.match(item.aggregatedOutput, said);
    assert.equal(existsSync(join(folder, "gate-ran")), false, "never ran in the computer");
  });
}

test("bash asks first on a server whose people can approve (accounts on): a !command's ask is never taken as an allow; it is refused as one no one can approve", { timeout: 240_000 }, async (t) => {
  const { folder, shell } = await servedShell(t, { body: { tools: ["bash"], toolSettings: { bash: { permission: "ask" } } }, more: { accounts: true, openSetup: true } });
  const item = await shell("touch ask-ran && echo wrote");
  assert.equal(item.status, "failed", JSON.stringify(item));
  assert.match(item.aggregatedOutput, /can't be approved/);
  assert.equal(existsSync(join(folder, "ask-ran")), false, "never ran in the computer");
});

test("bash granted with no setting: a person's !command runs in the computer", { timeout: 240_000 }, async (t) => {
  const { folder, shell } = await servedShell(t);
  const item = await shell("touch gate-ran && echo wrote");
  assert.deepEqual([item.status, item.aggregatedOutput], ["completed", "wrote\n"]);
  assert.equal(existsSync(join(folder, "gate-ran")), true);
});

for (const [where, more] of [["in the runner", {}], ["in a run's own process", { childRuns: {} }]]) {
  test(`${where}: a run with no computer runs nothing anywhere: nothing on the runner, no check asked`, { timeout: 240_000 }, async (t) => {
    const marker = join(process.env.TMPDIR ?? "/tmp", `ushell-runner-marker-${randomBytes(4).toString("hex")}`);
    const { folder, shell, hook } = await servedShell(t, { computer: false, more });
    const item = await shell(`touch ${marker}; touch nocomp-ran`);
    assert.equal(item.status, "failed");
    assert.match(item.aggregatedOutput, /no computer/);
    await new Promise((r) => setTimeout(r, 1_000));
    assert.equal(existsSync(marker), false, "ran on the runner");
    assert.equal(existsSync(join(folder, "nocomp-ran")), false, "ran in the run's folder on the runner");
    assert.equal(hook.got.filter(({ sent }) => sent.kind === "message_check").length, 0);
  });
}

test("a command naming a value the run holds is never run with that value cut out: an unquoted placeholder would be a live glob", { timeout: 240_000 }, async (t) => {
  const { folder, shell, got } = await servedShell(t, { envWith: { AGENTRUN_TEST_SHELL_TOKEN: SECRET } });
  for (const name of ["a", "e", "keep"]) writeFileSync(join(folder, name), "x");
  const echoed = await shell(`echo X ${SECRET} Y`);
  const removed = await shell(`rm -fv ${SECRET}`);
  for (const item of [echoed, removed]) assert.deepEqual([item.status, item.aggregatedOutput], ["failed", `${ALTERED}\n`]);
  assert.deepEqual(["a", "e", "keep"].filter((name) => existsSync(join(folder, name))), ["a", "e", "keep"], "nothing removed");
  assert.ok(!JSON.stringify(got).includes(SECRET));
});

test("a long blankless token the cut takes with its punctuation never runs as a changed command: no quote paired anew", { timeout: 240_000 }, async (t) => {
  const { folder, shell } = await servedShell(t);
  const blob = "QUJD".repeat(2300);
  const item = await shell(`echo "x${blob} y" ; echo "; touch PWNED; #"`);
  assert.equal(item.status, "failed", JSON.stringify(item).slice(0, 300));
  assert.equal(item.aggregatedOutput, `${ALTERED}\n`);
  assert.equal(existsSync(join(folder, "PWNED")), false);
});

// The real gate's give-back, on a run whose tool quota lets bash run once (`most: 1`).
test("a quota of one bash call: a !command whose exec throws gives its slot back to the real gate; a completed one keeps it", { timeout: 240_000 }, async (t) => {
  const { folder, shell } = await servedShell(t, { runBody: { tool_quotas: [{ tools: ["bash"], most: 1 }] } });
  // An exec that throws: the sandbox's spawn refuses a NUL in its argv.
  const thrown = await shell("touch nul-ran \u0000");
  assert.equal(thrown.status, "failed", JSON.stringify(thrown));
  const after = await shell("touch a-ran");
  const refused = await shell("touch b-ran");
  assert.equal(after.status, "completed", "the thrown command's slot came back");
  assert.equal(existsSync(join(folder, "a-ran")), true);
  assert.equal(refused.status, "failed");
  assert.equal(existsSync(join(folder, "b-ran")), false, "the completed one kept its slot");
});

test("a quota of one bash call: an interrupted !command (stopped twice) gives its slot back to the real gate once; the next runs, the one after is refused", { timeout: 240_000 }, async (t) => {
  const pgrep = (pattern) => {
    try {
      return execFileSync("pgrep", ["-f", pattern], { encoding: "utf8" }).trim();
    } catch {
      return "";
    }
  };
  const { folder, shell, got, ask } = await servedShell(t, { runBody: { tool_quotas: [{ tools: ["bash"], most: 1 }] } });
  got.length = 0;
  ask("thread/shellCommand", { threadId: "any", command: "sleep 41.913" });
  await until(() => got.some((m) => m.method === "turn/started"), "the turn");
  await until(() => pgrep("^sleep 41[.]913$") !== "", "the process up");
  const turnId = got.find((m) => m.method === "turn/started").params.turn.id;
  ask("turn/interrupt", { threadId: "any", turnId });
  ask("turn/interrupt", { threadId: "any", turnId });
  await until(() => got.some((m) => m.method === "turn/completed"), "stopped");
  await until(() => pgrep("^sleep 41[.]913$") === "", "the process gone", 5_000);
  const next = await shell("touch c-ran");
  const after = await shell("touch d-ran");
  assert.equal(next.status, "completed");
  assert.equal(existsSync(join(folder, "c-ran")), true, "the interrupted command's slot came back");
  assert.equal([after.status, existsSync(join(folder, "d-ran"))].join(" "), "failed false", "given back once, not twice");
});

// keptOutput and computerShell against the run's real redactor composition (run.redact over cut).
const realRedact = async (values) => {
  const { heldRedactor, secretRedactor } = await import("../dist/runner/redact.js");
  const cutR = heldRedactor(secretRedactor([]));
  const runR = heldRedactor(secretRedactor([]));
  cutR.hold(values);
  runR.hold(values);
  return (text) => runR(cutR(text));
};
const LOREM = "lorem ipsum dolor sit amet consectetur adipiscing elit sed do eiusmod tempor incididunt ut labore et dolore magna aliqua ";
const filler = (n) => LOREM.repeat(Math.ceil(n / LOREM.length) + 1).slice(0, n);
/** A piece of `form` 8 or more long that `text` holds (none of LOREM's). */
const pieceOf = (text, form) => {
  for (let n = Math.min(form.length, 40); n >= 8; n--) for (let i = 0; i + n <= form.length; i++) {
    const one = form.slice(i, i + n);
    if (text.includes(one) && !LOREM.includes(one)) return one;
  }
  return undefined;
};

test("keptOutput drops what came from past the cut: text just past the cap never appears", async () => {
  const { keptOutput } = await import("../dist/runner/codex-run-front.js");
  const { widestForm } = await import("../dist/held-form.js");
  const held = ["zq8Xv4Lr7Np2Wd9Ks5Hb3Tc6Jf"];
  const carry = widestForm(held);
  const raw = filler(2_000) + "MARKERPASTCUT" + filler(carry + 100);
  const { text, cut } = keptOutput(raw.slice(0, 2_000 + carry), 2_000, carry, await realRedact(held));
  assert.equal(cut, true);
  assert.ok(!text.includes("MARKERPASTCUT"), "text from past the cut was kept");
  assert.ok(text.length <= 2_000);
});

test("keptOutput: a read-ahead that ends in a held value keeps nothing from past the cut, and keeps the text before it", async () => {
  const { keptOutput } = await import("../dist/runner/codex-run-front.js");
  const { widestForm } = await import("../dist/held-form.js");
  const value = "zq8Xv4Lr7Np2Wd9Ks5Hb3Tc6Jf";
  const held = [value];
  const carry = widestForm(held);
  const redactNow = await realRedact(held);
  // The value whole in the read-ahead, ending where the read ends, and at points before that.
  for (const back of [0, 1, 7, 20]) {
    const past = "MARKERPASTCUT " + filler(carry - 14 - value.length - back) + value + filler(back);
    assert.equal(past.length, carry);
    const before = filler(2_000);
    const { text, cut } = keptOutput(before + past, 2_000, carry, redactNow);
    assert.equal(cut, true);
    assert.ok(!text.includes("MARKERPASTCUT"), `${back}: text from past the cut was kept: ${text.slice(-60)}`);
    assert.equal(text, before, `${back}: the text before the cut is kept whole`);
  }
});

test("the real computerShell at 1 MiB: a held value straddling the cap, in chunks, raw, base64 and hex: no piece of it is kept", async () => {
  const { computerShell } = await import("../dist/runner/cli-run-spec.js");
  const { widestForm } = await import("../dist/held-form.js");
  const value = "ghs_" + "Q7mZ2pLk9VtR4xNc8BwY1hJd6FsA3eGu0TiO";
  const held = [value];
  const redactNow = await realRedact(held);
  const carry = widestForm(held);
  const CAP = 1 << 20;
  const forms = { raw: (v) => v, b64: (v) => Buffer.from(`X${v}`).toString("base64"), hex: (v) => Buffer.from(v).toString("hex") };
  const left = [];
  for (const [name, spell] of Object.entries(forms)) for (const shift of [-20, -7, -1, 0, 3]) {
    const form = spell(value);
    const out = filler(CAP - Math.floor(form.length / 2) + shift) + form + " " + filler(carry + 5_000);
    const hands = { maxExecS: 600, exec: async (_c, o) => { for (let i = 0; i < out.length; i += 7_777) o.onOutput({ stream: "stdout", data: out.slice(i, i + 7_777) }); return { exitCode: 0, signal: null, timedOut: false }; } };
    const shell = computerShell(hands, "/workspace", async () => ({ release: () => {} }), redactNow, () => held);
    const done = await shell.run("x", { timeoutMs: 1_000, signal: new AbortController().signal });
    const found = pieceOf(done.output, form);
    if (found) left.push(`${name} ${shift}: ${found}`);
  }
  assert.deepEqual(left, []);
});

test("the real computerShell: a value first held while the command runs, longer than the read-ahead at its start and across the cap, leaves no piece of it", async () => {
  const { computerShell } = await import("../dist/runner/cli-run-spec.js");
  const { heldRedactor, secretRedactor } = await import("../dist/runner/redact.js");
  const CAP = 1 << 20;
  const valueOf = (n) => Array.from({ length: n }, (_, i) => "Q7mZ2pLk9VtR4xNc8BwY1hJd6FsA3eGu0TiO"[(i * 7 + (i >> 5)) % 36]).join("");
  // Wrapped: base64 in lines of 76, a form whose part the redactor does not find, as it does a long part of the others.
  const forms = { b64: (v) => Buffer.from(`X${v}`).toString("base64"), hex: (v) => Buffer.from(v).toString("hex"), wrapped: (v) => Buffer.from(`X${v}`).toString("base64").replace(/.{76}/g, "$&\n") };
  const left = [];
  // Held before its output comes (the read-ahead grows), and held only once all of it came, its form running past what
  // was read (the cut moves back).
  for (const [when, length, at] of [["before its output", 3_000, (form) => CAP - Math.floor(form.length / 2)], ["after its output", 60_000, () => CAP - 1_000]]) {
    for (const [name, spell] of Object.entries(forms)) {
      const value = valueOf(length);
      const held = ["short-value-0123456789ab"];
      const cutR = heldRedactor(secretRedactor([]));
      const runR = heldRedactor(secretRedactor([]));
      cutR.hold(held);
      runR.hold(held);
      const hold = () => (held.push(value), cutR.hold([value]), runR.hold([value]));
      const form = spell(value);
      const out = filler(at(form)) + form + " " + filler(200_000);
      const hands = {
        maxExecS: 600,
        exec: async (_c, o) => {
          if (when === "before its output") hold();
          for (let i = 0; i < out.length; i += 7_777) o.onOutput({ stream: "stdout", data: out.slice(i, i + 7_777) });
          if (when === "after its output") hold();
          return { exitCode: 0, signal: null, timedOut: false };
        },
      };
      const shell = computerShell(hands, "/workspace", async () => ({ release: () => {} }), (text) => runR(cutR(text)), () => held);
      const done = await shell.run("x", { timeoutMs: 1_000, signal: new AbortController().signal });
      // What a cut would leave is the form's start: any 16 of its first 4,000 characters.
      const found = Array.from({ length: Math.min(form.length, 4_000) - 15 }, (_, i) => form.slice(i, i + 16)).find((piece) => done.output.includes(piece));
      if (found) left.push(`${when} ${name}: ${found}`);
      assert.match(done.output, /more characters of output not kept\]\n$/, `${when} ${name}`);
    }
  }
  assert.deepEqual(left, []);
});

test("the real computerShell: once output was dropped nothing more is read, even when a longer value held then widens the read-ahead; no piece of it is kept", async () => {
  const { computerShell } = await import("../dist/runner/cli-run-spec.js");
  const { heldRedactor, secretRedactor } = await import("../dist/runner/redact.js");
  const CAP = 1 << 20;
  const READ_MIN = 64 << 10;
  const value = Array.from({ length: 60_000 }, (_, i) => "Q7mZ2pLk9VtR4xNc8BwY1hJd6FsA3eGu0TiO"[(i * 7 + (i >> 5)) % 36]).join("");
  const held = ["short-value-0123456789ab"];
  const cutR = heldRedactor(secretRedactor([]));
  const runR = heldRedactor(secretRedactor([]));
  cutR.hold(held);
  runR.hold(held);
  // Base64 in lines of 76 (a form whose part the redactor does not find), from just before the cap to past the first read.
  const form = Buffer.from(`X${value}`).toString("base64").replace(/.{76}/g, "$&\n");
  const out = filler(CAP - 1_000) + form + " " + filler(600_000);
  let heldAt;
  const hands = {
    maxExecS: 600,
    exec: async (_c, o) => {
      for (let i = 0; i < out.length; i += 7_777) {
        o.onOutput({ stream: "stdout", data: out.slice(i, i + 7_777) });
        // Held once the output has passed the first read-ahead (some of it dropped), and the chunks keep coming.
        if (heldAt === undefined && i + 7_777 > CAP + READ_MIN) (heldAt = i), held.push(value), cutR.hold([value]), runR.hold([value]);
      }
      return { exitCode: 0, signal: null, timedOut: false };
    },
  };
  const shell = computerShell(hands, "/workspace", async () => ({ release: () => {} }), (text) => runR(cutR(text)), () => held);
  const done = await shell.run("x", { timeoutMs: 1_000, signal: new AbortController().signal });
  assert.ok(heldAt !== undefined && heldAt + 7_777 < out.length, "chunks kept coming after the value was held");
  const found = Array.from({ length: 4_000 - 15 }, (_, i) => form.slice(i, i + 16)).find((piece) => done.output.includes(piece));
  assert.equal(found, undefined, "a piece of the value's form was kept");
  // Read: the cap and the first read-ahead, nothing after. Cut: one widest form of the value back from that read's end.
  const carry = Math.max(READ_MIN, 9 * value.length + 16);
  const cut = Math.max(0, Math.min(CAP, CAP + READ_MIN - carry));
  assert.ok(done.output.endsWith(`[${out.length - cut} more characters of output not kept]\n`), done.output.slice(-80));
});

test("a held value written to standard output in three pieces, with error output between them, reaches neither the client nor the record in any piece", async (t) => {
  const { computerShell } = await import("../dist/runner/cli-run-spec.js");
  const token = "zq8Xv4Lr7Np2Wd9Ks5Hb3Tc6JfYm1Qa8Ue";
  const pieces = [token.slice(0, 11), token.slice(11, 22), token.slice(22)];
  const hands = {
    maxExecS: 600,
    exec: async (_c, o) => {
      o.onOutput({ stream: "stdout", data: `token: ${pieces[0]}` });
      o.onOutput({ stream: "stderr", data: "warning: slow\n" });
      o.onOutput({ stream: "stdout", data: pieces[1] });
      o.onOutput({ stream: "stderr", data: "warning: slower\n" });
      o.onOutput({ stream: "stdout", data: `${pieces[2]}\ndone\n` });
      return { exitCode: 0, signal: null, timedOut: false };
    },
  };
  // The front's own redactor knows nothing of the token: only the shell's cut of each stream stands between it and both.
  const shell = computerShell(hands, "/workspace", async () => ({ release: () => {} }), await realRedact([token]), () => [token]);
  const { send, got, records, rows } = await front(t, { shell, check: async (text) => text });
  send("thread/shellCommand", { threadId: "th-1", command: "print-token" });
  await until(() => records.length === 1 && rows.length === 1 && got.some((m) => m.method === "turn/completed"), "the record, the row and the turn's end");
  const shown = JSON.stringify(got);
  for (const piece of pieces) {
    assert.ok(!shown.includes(piece), `the client was sent ${piece}`);
    assert.ok(!records[0].includes(piece), `the record holds ${piece}`);
    assert.ok(!JSON.stringify(rows).includes(piece), `the row holds ${piece}`);
  }
  assert.equal(rows[0].output, "token: [redacted]\ndone\nwarning: slow\nwarning: slower\n", "the row's output is the record's");
  assert.equal(commandTurn(got).completed.aggregatedOutput, "token: [redacted]\ndone\nwarning: slow\nwarning: slower\n", "standard output, then error output, each whole");
});

test("a held value in wrapped base64 whose start ends standard output and whose rest begins error output reaches neither the client nor the record", async (t) => {
  const { computerShell } = await import("../dist/runner/cli-run-spec.js");
  const value = Array.from({ length: 300 }, (_, i) => "Q7mZ2pLk9VtR4xNc8BwY1hJd6FsA3eGu0TiO"[(i * 7 + (i >> 5)) % 36]).join("");
  const lines = Buffer.from(`X${value}`).toString("base64").match(/.{1,76}/g);
  const half = Math.ceil(lines.length / 2);
  const hands = {
    maxExecS: 600,
    exec: async (_c, o) => {
      // No newline after the start: the join puts the one between the two, and the form is whole across it.
      o.onOutput({ stream: "stdout", data: `listing\n${lines.slice(0, half).join("\n")}` });
      o.onOutput({ stream: "stderr", data: `${lines.slice(half).join("\n")}\nwarning: done\n` });
      return { exitCode: 0, signal: null, timedOut: false };
    },
  };
  // The front's own redactor knows nothing of the value: only the shell's cuts stand between it and both.
  const shell = computerShell(hands, "/workspace", async () => ({ release: () => {} }), await realRedact([value]), () => [value]);
  const { send, got, records, rows } = await front(t, { shell, check: async (text) => text });
  send("thread/shellCommand", { threadId: "th-1", command: "print-wrapped" });
  await until(() => records.length === 1 && rows.length === 1 && got.some((m) => m.method === "turn/completed"), "the record, the row and the turn's end");
  const shown = JSON.stringify(got);
  for (const line of lines) {
    const piece = line.slice(0, 16);
    assert.ok(!shown.includes(piece), `the client was sent ${piece}`);
    assert.ok(!records[0].includes(piece), `the record holds ${piece}`);
    assert.ok(!rows[0].output.includes(piece), `the row holds ${piece}`);
  }
});

test("each command's exec runs in a call's own booking, user-shell-<uuid>, one per command, with no paid booking", async () => {
  const { computerShell } = await import("../dist/runner/cli-run-spec.js");
  const { carriedLedger, inToolCall } = await import("../dist/paid-calls.js");
  const seen = [];
  const hands = { maxExecS: 600, exec: async () => { const ledger = carriedLedger(); seen.push({ in: inToolCall(), call: ledger?.call, paid: ledger?.paid !== undefined }); return { exitCode: 0, signal: null, timedOut: false }; } };
  const shell = computerShell(hands, "/workspace", async () => ({ release: () => {} }), (text) => text, () => []);
  for (let i = 0; i < 3; i++) await shell.run(`echo ${i}`, { timeoutMs: 1_000, signal: new AbortController().signal });
  assert.ok(seen.every((one) => one.in && /^user-shell-[0-9a-f-]{36}$/.test(one.call) && !one.paid), JSON.stringify(seen));
  assert.equal(new Set(seen.map((one) => one.call)).size, 3, "a booking of its own per command");
});

test("a client's place is taken before its checks: six at once with a slow check, four run and two are refused in words, never checked or admitted", async (t) => {
  const checked = [];
  const admitted = [];
  const ends = [];
  const shell = {
    cwd: "/workspace",
    maxMs: 600_000,
    admit: async (command) => (admitted.push(command), { release: () => {} }),
    run: (command, { signal }) => new Promise((resolve, reject) => {
      signal.addEventListener("abort", () => reject(new Error("aborted")));
      ends.push(() => resolve({ exitCode: 0, output: "", timedOut: false }));
    }),
  };
  const { got, send } = await front(t, { shell, check: async (text) => (checked.push(text), await new Promise((resolve) => setTimeout(resolve, 200)), text) });
  const ids = [1, 2, 3, 4, 5, 6].map((n) => send("thread/shellCommand", { threadId: "th", command: `cmd${n}` }));
  const ended = () => got.filter((m) => m.method === "item/completed").map((m) => m.params.item);
  await until(() => ended().length === 2 && admitted.length === 4, "two refused, four admitted");
  assert.ok(ended().every((item) => /at most 4 ! commands run at once/.test(item.aggregatedOutput)), JSON.stringify(ended()));
  assert.equal(checked.length, 4, "the refused ones were never checked");
  for (const id of ids) assert.ok(got.some((m) => m.id === id && m.result), "every request answered, none with an error");
  for (const end of ends) end();
});

test("a client's place frees on a throw and on an interrupt: with four held by throws, then by interrupts, a fifth still runs", async (t) => {
  const admitted = [];
  const shell = {
    cwd: "/workspace",
    maxMs: 600_000,
    admit: async (command) => (admitted.push(command), { release: () => {} }),
    run: (command, { signal }) => new Promise((resolve, reject) => {
      if (command.startsWith("throw")) return setTimeout(() => reject(new Error("gone")), 20);
      signal.addEventListener("abort", () => reject(new Error("aborted")));
    }),
  };
  const { got, send } = await front(t, { shell, check: async (text) => text });
  const ended = () => got.filter((m) => m.method === "item/completed").length;
  for (const n of [1, 2, 3, 4]) send("thread/shellCommand", { threadId: "th", command: `throw${n}` });
  await until(() => ended() === 4, "four throws ended");
  for (const n of [1, 2, 3, 4]) send("thread/shellCommand", { threadId: "th", command: `hang${n}` });
  await until(() => got.filter((m) => m.method === "turn/started").length === 8, "four hangs started");
  const turns = got.filter((m) => m.method === "turn/started").map((m) => m.params.turn.id).slice(4);
  for (const turnId of turns) send("turn/interrupt", { threadId: "th", turnId });
  await until(() => ended() === 8, "four interrupted");
  send("thread/shellCommand", { threadId: "th", command: "fifth" });
  await until(() => admitted.includes("fifth"), "the fifth ran");
});

// The run's timeline row of a person's `!command` (shellRow, written on the run's journal as USER_SHELL): the record's own
// parts, cut as the record is, for a command that ran; none for one that did not, as a refused message is written nowhere.
const recordParts = (record) => {
  const found = /^<user_shell_command>\n<command>\n([\s\S]*)\n<\/command>\n<result>\nExit code: [^\n]*\nDuration: [^\n]*\nOutput:\n([\s\S]*)\n<\/result>\n<\/user_shell_command>$/.exec(record);
  assert.ok(found, record.slice(0, 300));
  return { command: found[1], output: found[2] };
};

test("a !command that ran writes one row: its command as checked and its output as the record keeps them, each cut by the redactor, its exit code and time", async (t) => {
  const shell = { cwd: "/workspace", maxMs: 600_000, admit: async () => ({ release: () => {} }), run: async () => ({ exitCode: 3, output: `token ${SECRET}\n`, timedOut: false }) };
  const { send, records, rows } = await front(t, { shell, check: async (text) => text });
  send("thread/shellCommand", { threadId: "th-1", command: `echo token ${SECRET}; exit 3` });
  await until(() => records.length === 1 && rows.length === 1, "the record and the row");
  assert.ok(!JSON.stringify(rows).includes(SECRET), JSON.stringify(rows));
  const [row] = rows;
  assert.deepEqual([row.command, row.output, row.exitCode], ["echo token [redacted]; exit 3", "token [redacted]\n", 3]);
  assert.ok(Number.isInteger(row.durationMs) && row.durationMs >= 0);
  assert.deepEqual({ command: row.command, output: row.output }, recordParts(records[0]), "the record's own parts");
});

test("a row's output is the record's: redacted before the record's cut, so a held value across it leaves no part of it; never the output as it came", async (t) => {
  const RECORD_CAP = 10_000;
  for (const at of [-4, -SECRET.length + 1, 0]) {
    const output = `${"x".repeat(RECORD_CAP + at)}${SECRET}tail${"y".repeat(100)}\n`;
    const shell = { cwd: "/workspace", maxMs: 600_000, admit: async () => ({ release: () => {} }), run: async () => ({ exitCode: 0, output, timedOut: false }) };
    const { send, records, rows } = await front(t, { shell, check: async (text) => text });
    send("thread/shellCommand", { threadId: "th-1", command: "cat big" });
    await until(() => records.length === 1 && rows.length === 1, "the record and the row");
    assert.ok(!rows[0].output.includes(SECRET.slice(0, 4)), `${at}: ${rows[0].output.slice(RECORD_CAP - 20, RECORD_CAP + 60)}`);
    assert.equal(rows[0].output, recordParts(records[0]).output, `${at}: the record's own output`);
    assert.ok(rows[0].output.length < output.length && /more characters not kept\]$/.test(rows[0].output), "kept to the record's bound");
  }
});

test("a !command that does not run writes no row: a check's refusal, the gate's, a changed text, no computer, past the client's bound", async (t) => {
  const ran = [];
  const runs = { cwd: "/workspace", maxMs: 600_000, run: async (command) => (ran.push(command), { exitCode: 0, output: "ran\n", timedOut: false }) };
  const cases = [
    ["a check's refusal", { shell: { ...runs, admit: async () => ({ release: () => {} }) }, check: async () => { throw new Error("This message was not sent: Not here."); } }],
    ["the gate's", { shell: { ...runs, admit: async () => ({ refused: "agentrun: the command was not run: bash is denied here" }) }, check: async (text) => text }],
    ["a changed text", { shell: { ...runs, admit: async () => ({ release: () => {} }) }, check: async (text) => text.replace("words", "[redacted]") }],
    ["no computer", { check: async (text) => text }],
  ];
  for (const [what, given] of cases) {
    const { got, send, records, rows } = await front(t, given);
    send("thread/shellCommand", { threadId: "th-1", command: "echo some words" });
    await until(() => got.some((m) => m.method === "turn/completed"), `${what}: the turn ends`);
    await new Promise((r) => setTimeout(r, 50));
    assert.deepEqual([rows, records, commandTurn(got).completed.status], [[], [], "failed"], what);
  }
  assert.deepEqual(ran, [], "none ran");
  // A row that cannot be written leaves the command's turn and its record as they were.
  const shell = { ...runs, admit: async () => ({ release: () => {} }) };
  const records = [];
  const opened = await startRunFront({ session: { attach: (client) => ({ receive: (m) => client.send({ id: m.id, result: {} }), close: () => {} }), record: async (text) => void records.push(text) }, door: { submit: async () => {}, interrupt: async () => {}, check: async (text) => text }, listen: { bind: "127.0.0.1" }, redact, shell, shellRow: async () => { throw new Error("the journal is gone"); } });
  t.after(() => opened.close());
  const ws = new WebSocket(`ws://127.0.0.1:${opened.port}`, { headers: { authorization: `Bearer ${opened.token}` } });
  t.after(() => ws.terminate());
  await new Promise((resolve, reject) => (ws.once("open", resolve), ws.once("error", reject)));
  const got = [];
  ws.on("message", (raw) => got.push(JSON.parse(String(raw))));
  ws.send(JSON.stringify({ id: "c1", method: "thread/shellCommand", params: { threadId: "th-1", command: "echo fine" } }));
  await until(() => records.length === 1 && got.some((m) => m.method === "turn/completed"), "the record and the turn's end");
  assert.equal(commandTurn(got).completed.status, "completed");
});

// End to end on a served run: a person's `!command` that ran is on the run's timeline as their pair of rows, read through
// the API as any client reads it; one the message check refused is not; no message is added.
for (const [where, more] of [["in the runner", {}], ["in a run's own process", { childRuns: {} }]]) {
  test(`${where}: a !command that ran is on the run's timeline as the person's call and result, as its client saw it; a refused one is not`, { timeout: 240_000 }, async (t) => {
    const host = (sent) => (sent.text === "touch refused-ran" ? { verdict: "refuse", message: "Not here.", category: "abuse" } : { verdict: "allow" });
    const { id, folder, shell, server } = await servedShell(t, { host, more, envWith: { AGENTRUN_TEST_SHELL_TOKEN: SECRET } });
    writeFileSync(join(folder, "held.txt"), `token ${SECRET}\n`);
    const refused = await shell("touch refused-ran");
    assert.equal(refused.status, "failed");
    const ran = await shell("cat held.txt");
    assert.equal(ran.status, "completed", JSON.stringify(ran));
    let rows = [];
    await until(async () => (rows = (await server.api("GET", `/runs/${id}/timeline`)).body.rows ?? []).filter((row) => row.source === "user_shell").length === 2, "the command's rows", 30_000);
    const mine = rows.filter((row) => row.source === "user_shell");
    assert.deepEqual(mine.map((row) => [row.kind, row.tool_name, row.summary]), [["tool_use", "bash", "You ran `cat held.txt`"], ["tool_result", "bash", "You ran `cat held.txt`"]]);
    assert.deepEqual([mine[0].tool_input_preview, mine[1].tool_status, mine[1].tool_result_preview, mine[0].tool_use_id], ["cat held.txt", "success", ran.aggregatedOutput, mine[1].tool_use_id], "the output its client was shown");
    assert.ok(rows.indexOf(mine[0]) < rows.indexOf(mine[1]));
    assert.ok(!JSON.stringify(rows).includes("refused-ran"), "the refused command has no row");
    assert.deepEqual(rows.filter(isMessageRow), [], "no message");
    // The runner holds its environment's values; a run's own process holds none of them (as for a typed turn).
    if (!more.childRuns) assert.ok(!JSON.stringify(rows).includes(SECRET) && mine[1].tool_result_preview === "token [redacted]\n", JSON.stringify(mine));
    // A credential file the person printed: once the run ends, its share export cuts the output as one dump, as it cuts the
    // model's own `cat` of it (the call's context read from the calls read's tool_input).
    const password = `Pw${randomBytes(9).toString("hex")}`;
    writeFileSync(join(folder, ".pgpass"), `db.sample.zz:5432:app:svc:${password}\n`);
    assert.equal((await shell("cat .pgpass")).status, "completed");
    await until(async () => ((await server.api("GET", `/runs/${id}/timeline`)).body.rows ?? []).filter((row) => row.source === "user_shell").length === 4, "the second command's rows", 30_000);
    assert.ok([200, 202].includes((await server.api("POST", `/runs/${id}/cancel`, {})).status));
    await until(async () => (await server.api("GET", `/runs/${id}`)).body.poll_after_ms === 0, "the run ended", 60_000);
    const exported = await server.api("GET", `/runs/${id}/export`);
    assert.equal(exported.status, 200, JSON.stringify(exported.body).slice(0, 400));
    const text = JSON.stringify(exported.body);
    assert.ok(!text.includes(password), "the password is not carried");
    assert.match(text, /\[redacted:credential-file/);
  });
}
