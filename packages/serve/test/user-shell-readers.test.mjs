// A person's own `!command` rows (timeline.ts USER_SHELL, `source` user_shell) are no call of the run's model: every reader
// of the model's calls passes over them. A run a learned workflow served stays on its learned path (no end-of-run turn, so
// nothing paid for it) and the compile turn's trace never holds them; graders, the run's trace and a stop's webhook mark
// read the run as they would with no such command.
import assert from "node:assert/strict";
import { test } from "node:test";

const { onlyLearnedWorkflows, runPathOf, traceFrom } = await import("../dist/runner/learning-end.js");
const { callsOf } = await import("../dist/template-eval.js");
const { traceSpans } = await import("../dist/run-trace.js");
const { waitMarkerOf } = await import("../dist/webhooks.js");
const { timelineOf, USER_SHELL } = await import("../dist/timeline/index.js");

const row = (kind, extra = {}) => ({ id: `${kind}-${extra.tool_use_id ?? ""}${extra.id ?? ""}`, timestamp: "2026-12-21T02:22:45.000Z", created_at: "2026-12-21T02:22:45.000Z", kind, summary: null, agent_label: null, tool_name: null, tool_use_id: null, tool_status: null, tool_input_preview: null, tool_result_preview: null, tool_result_size_bytes: null, text: null, conversation_id: 1, ...extra });
const asked = row("user_message", { summary: "You: book it", text: "book it" });
const learned = [row("tool_use", { tool_name: "learned_workflow", tool_use_id: "c1", tool_input_preview: "book" }), row("tool_result", { tool_name: "learned_workflow", tool_use_id: "c1", tool_status: "success", tool_result_preview: "booked" })];
const answer = row("final_answer", { text: "Booked.", summary: "Booked." });
/** A person's command's two rows as the timeline makes them. */
const mine = (command, exit_code = 0, id = 7) => timelineOf([{ kind: USER_SHELL, id, conversationId: 1, data: { command, output: "out\n", exit_code, duration_ms: 3, at: Date.parse("2026-12-21T02:22:46.000Z") } }]).filter((r) => r.source === "user_shell");

test("a run a learned workflow served stays on its learned path with a person's command in it, failed or not: no end-of-run turn", () => {
  const plain = [asked, ...learned, answer];
  assert.deepEqual([onlyLearnedWorkflows(plain), runPathOf(plain)], [true, "workflow"]);
  for (const pair of [mine("cat notes.md"), mine("false", 1)]) {
    const rows = [asked, ...learned, ...pair, answer];
    assert.equal(pair.length, 2);
    assert.deepEqual([onlyLearnedWorkflows(rows), runPathOf(rows)], [true, "workflow"], pair[1].summary);
  }
  assert.equal(runPathOf([asked, ...mine("ls"), answer]), "agent", "a person's command alone is no learned call, nor any call of the agent's");
});

test("the compile turn's trace and the graders' calls hold the agent's calls alone, never a person's command", () => {
  const rows = [asked, ...learned, ...mine("cat ~/private-notes.md"), answer];
  const trace = traceFrom(rows, []);
  assert.deepEqual(trace.calls.map((one) => one.tool), ["learned_workflow"]);
  assert.ok(!JSON.stringify(trace).includes("private-notes"), JSON.stringify(trace));
  assert.deepEqual(callsOf(rows, "codex").map((one) => one.name), callsOf([asked, ...learned, answer], "codex").map((one) => one.name));
  assert.ok(!JSON.stringify(callsOf(rows, "codex")).includes("private-notes"));
});

test("the run's trace and a stop's webhook mark read the same with a person's command as without it", () => {
  const without = [asked, ...learned, answer];
  const rows = [asked, ...learned, answer, ...mine("ls")];
  assert.deepEqual(traceSpans(rows, []), traceSpans(without, []));
  assert.equal(waitMarkerOf(rows, null, false, "learning"), waitMarkerOf(without, null, false, "learning"), "a stop's mark never moves for it");
});

test("a reopen reads past a person's command written after the run's end: the root still ends on its end, so the stopped turn is settled and the follow-up is the claim's turn", async () => {
  const { lastRootStep } = await import("../dist/runner/adapter-loop.js");
  const { KINDS } = await import("../dist/runner/journal-kinds.js");
  const { HOST_PHASE } = await import("../dist/timeline/index.js");
  const end = { kind: KINDS.end, data: { state: "stopped", outcome: "stopped" } };
  const shell = { kind: USER_SHELL, data: { command: "ls", output: "", exit_code: 0, duration_ms: 2, at: 0 } };
  assert.equal(lastRootStep([{ kind: "pi.user" }, end, shell]), end, "a command that landed after the end");
  assert.equal(lastRootStep([{ kind: "pi.user" }, end, shell, { kind: HOST_PHASE, data: {} }, shell]), end, "with other bookkeeping between");
  const follow = { kind: "pi.user" };
  assert.equal(lastRootStep([end, shell, follow]), follow, "a follow-up already under way is no fresh reopen");
});

test("a reopen reads past what pi writes as its open turn is cut behind the run's end, and past nothing of a turn that went on", async () => {
  const { lastRootStep } = await import("../dist/runner/adapter-loop.js");
  const { KINDS } = await import("../dist/runner/journal-kinds.js");
  const [asked, end] = [{ kind: "pi.user" }, { kind: KINDS.end, data: { state: "stopped", outcome: "stopped" } }];
  const result = (...codes) => ({ kind: "pi.tool-result", data: { diagnostics: codes.map((code) => ({ code })) } });
  const answer = (stopReason) => ({ kind: "pi.assistant", model: [{ role: "assistant", stopReason }] });
  assert.equal(lastRootStep([asked, end, result("aborted"), result("aborted")]), end, "the calls it cut");
  assert.equal(lastRootStep([asked, end, answer("aborted")]), end, "the answer it cut");
  const [ran, said, cut] = [result(), answer("stop"), result("aborted")];
  assert.equal(lastRootStep([asked, end, ran]), ran, "a call that ran");
  assert.equal(lastRootStep([asked, end, said]), said, "an answer");
  assert.equal(lastRootStep([end, asked, cut]), cut, "a turn after the end, cut in its turn");
});
