// A person's `!command` on the run's timeline (USER_SHELL, written by runner/codex-run-front.ts shellRow): a `tool_use` row
// and its `tool_result` row, `source` user_shell, the person's, where it ran among the run's turns. Never a message, a
// turn or a tool call of the model's. Fixed times: no clock, no sleeps.
import assert from "node:assert/strict";
import { test } from "node:test";
import { cutTurnRowOf, rootModelError } from "../dist/end-evidence.js";
import { isMessageRow, runMetricsOf, timelineOf, timelineReducer, USER_SHELL } from "../dist/timeline/index.js";
import { assistant, call, custom, result, user } from "./timeline-lib-support.mjs";

const T0 = Date.UTC(2026, 9, 15, 20, 14, 0); // the support's own clock (timeline-lib-support.mjs)
const iso = (s) => new Date(T0 + s * 1000).toISOString();
const SECRET = `held-${"value"}-91be2c`;
const redact = (text) => text.replaceAll(SECRET, "[redacted]");
const shell = (data, s) => custom(USER_SHELL, { duration_ms: 40, at: T0 + s * 1000, ...data });

/** A run's log: the person's first message, the model's call and answer, then two `!` lines between that turn and the next
 *  message (one that printed, one that failed), then the next turn. */
const log = () => [
  user("look around", 0),
  assistant([call("c1", "bash", { command: "ls" })], 1),
  result("c1", "bash", "README.md\n", 2),
  assistant([{ type: "text", text: "One file." }], 3),
  shell({ command: "cat README.md", output: "# hello\n", exit_code: 0 }, 4),
  shell({ command: "false", output: "", exit_code: 1 }, 5),
  user("what did that print", 6),
  assistant([{ type: "text", text: "A heading." }], 7),
];

const mine = (rows) => rows.filter((row) => row.source === "user_shell");

test("a !command that ran shows as a call and its result, the person's, in order where it ran, each at its own time", () => {
  const entries = log();
  const rows = timelineOf(entries, { settled: true });
  assert.deepEqual(rows.map((row) => [row.kind, row.source ?? null, row.summary]).filter(([kind]) => kind !== "usage"), [
    ["user_message", null, "You: look around"],
    ["tool_use", null, "Ran `ls`"],
    ["tool_result", null, rows.find((row) => row.kind === "tool_result" && !row.source).summary],
    ["final_answer", null, "One file."],
    ["tool_use", "user_shell", "You ran `cat README.md`"],
    ["tool_result", "user_shell", "You ran `cat README.md`"],
    ["tool_use", "user_shell", "You ran `false`"],
    ["tool_result", "user_shell", "You ran `false`: exit 1"],
    ["user_message", null, "You: what did that print"],
    ["final_answer", null, "A heading."],
  ]);
  const [use, done, failedUse, failed] = mine(rows);
  // Its entry is written as it ended: the call row at its start (duration_ms, 40, before), the result at its end.
  assert.deepEqual([use.tool_name, use.tool_input_preview, use.tool_use_id, use.timestamp], ["bash", "cat README.md", done.tool_use_id, new Date(T0 + 4000 - 40).toISOString()]);
  assert.equal(Date.parse(done.timestamp) - Date.parse(use.timestamp), 40, "a client reads how long it ran");
  assert.deepEqual([done.tool_status, done.tool_result_preview, done.tool_result_size_bytes, done.timestamp], ["success", "# hello\n", 8, iso(4)]);
  assert.deepEqual([failed.tool_status, failed.tool_result_preview, failed.tool_use_id], ["failed", null, failedUse.tool_use_id]);
  assert.notEqual(use.tool_use_id, failedUse.tool_use_id, "each command its own pair");
  const live = timelineReducer();
  live.apply(entries.map((entry) => ({ type: "entry_appended", entry })));
  assert.deepEqual(mine(live.rows()).map((row) => [row.id, row.kind, row.summary]), mine(rows).map((row) => [row.id, row.kind, row.summary]), "live, the same rows");
});

test("its end in words: exit 0 succeeded, any other code, a signal or an unknown end failed; one with no command shows nothing", () => {
  const ended = (data) => mine(timelineOf([shell({ command: "run-it", output: "", ...data }, 0)])).map((row) => [row.kind, row.tool_status, row.summary]);
  assert.deepEqual(ended({ exit_code: 0 }), [["tool_use", null, "You ran `run-it`"], ["tool_result", "success", "You ran `run-it`"]]);
  assert.deepEqual(ended({ exit_code: 2 })[1], ["tool_result", "failed", "You ran `run-it`: exit 2"]);
  assert.deepEqual(ended({ exit_code: null })[1], ["tool_result", "failed", "You ran `run-it`: ended by a signal"]);
  assert.deepEqual(ended({})[1], ["tool_result", "failed", "You ran `run-it`: its end is not known"]);
  assert.deepEqual(mine(timelineOf([shell({ command: "", output: "x", exit_code: 0 }, 0)])), []);
});

test("a held value in its command or output is cut by the host's redactor in both rows, as a person's message is", () => {
  const rows = timelineOf([shell({ command: `echo ${SECRET}`, output: `token ${SECRET}\n`, exit_code: 0 }, 0)], { redact });
  const shown = JSON.stringify(mine(rows));
  assert.ok(!shown.includes(SECRET), shown);
  const [use, done] = mine(rows);
  assert.deepEqual([use.summary, use.tool_input_preview, done.tool_result_preview], ["You ran `echo [redacted]`", "echo [redacted]", "token [redacted]\n"]);
});

test("neither a message nor a turn nor the model's call: message rows, the turn's answer, the model's last error and the run's metrics read the same with or without it", () => {
  const entries = log();
  const without = entries.filter((entry) => entry.kind !== USER_SHELL);
  const [a, b] = [timelineOf(without, { settled: true }), timelineOf(entries, { settled: true })];
  assert.deepEqual(b.filter(isMessageRow).map((row) => row.id), a.filter(isMessageRow).map((row) => row.id), "the same messages");
  assert.equal(cutTurnRowOf(b)?.id, cutTurnRowOf(a)?.id, "the same turn's answer");
  assert.deepEqual(runMetricsOf(entries), runMetricsOf(without), "no tool call and no request of the run's");
  // A turn that ended on the model's error, then a person's command: the error is still the turn's last word.
  const erred = [user("go", 0), assistant([], 1, { stopReason: "error", errorMessage: "the model failed", usage: { input: 0, output: 0, cost: { total: 0 } } })];
  const after = [...erred, shell({ command: "ls", output: "", exit_code: 0 }, 2)];
  const before = rootModelError(timelineOf(erred, { settled: true }));
  assert.equal(before?.kind, "error", "the model's error is the turn's last row");
  assert.equal(rootModelError(timelineOf(after, { settled: true }))?.id, before.id, "a person's command after it continues no turn");
});

test("read with its calls, a !command's rows carry the command as the call's input and its redacted output as the result's text, as the model's own bash call does", () => {
  const entries = [shell({ command: `echo ${SECRET}`, output: `token ${SECRET}\nsecond line\n`, exit_code: 0 }, 0)];
  const rows = mine(timelineOf(entries, { redact, calls: true }));
  const use = rows.find((row) => row.kind === "tool_use");
  const done = rows.find((row) => row.kind === "tool_result");
  assert.deepEqual(use.tool_input, { command: "echo [redacted]" });
  assert.equal(done.tool_result_text, "token [redacted]\nsecond line\n", "the output as the record has it, redacted");
  assert.ok(!JSON.stringify(rows).includes(SECRET));
  // Read without its calls, neither carries them.
  const plain = mine(timelineOf(entries, { redact }));
  assert.ok(plain.every((row) => row.tool_input === undefined && row.tool_result_text === undefined));
});

test("a !command after the turn ended on the run's question leaves it ended there: the turn's end is still the ask (the loop waits for the person), and the run still waits on its question, a message its answer", async () => {
  const { momentOf, pendingOf, withAsks } = await import("../dist/run-view.js");
  const { endedOnTurnEndingTool } = await import("../dist/timeline/index.js");
  const asked = [user("tidy the repo", 0), assistant([call("a1", "ask_person", { question: "Which folder?" })], 1), result("a1", "ask_person", "asked", 2)];
  const then = [...asked, shell({ command: "ls", output: "src\n", exit_code: 0 }, 3)];
  assert.equal(endedOnTurnEndingTool(asked), "a1");
  assert.equal(endedOnTurnEndingTool(then), "a1", "the !command is no step of the turn's");
  const { turnEndedOnAsk } = await import("../dist/store-reads/journal.js");
  assert.equal(turnEndedOnAsk(then), "a1", "as the run's loop reads it before it waits for the person");
  const rows = withAsks(timelineOf(then, { settled: true }));
  assert.equal(pendingOf(rows)?.question, "Which folder?", "still the person's question");
  const run = { id: "r1", agentId: "a1", harness: "codex", kind: "agentic", cancel: false, working: false, submitted: 0, updatedAt: iso(3), rows, turns: { end: () => undefined, open: 0 }, meta: {} };
  const moment = momentOf(run, { budgetWaiting: () => false, paused: () => false, browserAsk: () => undefined }, true);
  assert.equal(moment.awaitingAnswer, true, "a message answers it");
});
