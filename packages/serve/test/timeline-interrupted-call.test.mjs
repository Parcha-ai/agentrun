// A call that a stop, a cancel or its process's end cut off says so on its result row (`interrupted`), whatever harness
// ran it, so a client need not show it as one that failed. A call that failed by itself, was refused or finished never
// says it. Its `tool_status` stays what it was.
import assert from "node:assert/strict";
import { test } from "node:test";
import { groupTimeline, renderText, timelineOf, timelineReducer } from "../dist/timeline/index.js";
import { piShaped } from "../dist/store-reads/journal.js";
import { KINDS as JOURNAL } from "../dist/runner/journal-kinds.js";
import { assistant, call, result, user } from "./timeline-lib-support.mjs";

const live = (entries) => {
  const reducer = timelineReducer({});
  reducer.apply(entries.map((entry) => ({ type: "entry_appended", entry })));
  return reducer.rows();
};
const marks = (rows) => Object.fromEntries(rows.filter((row) => row.kind === "tool_result").map((row) => [row.tool_use_id, [row.tool_status, row.interrupted, row.refused]]));
const calls = (...ids) => assistant(ids.map((id) => call(id, "bash", { command: `sleep ${id.length}` })), 1);
const ended = (id, code, more = {}) => {
  const entry = result(id, "bash", code ?? "no such file", 2, { isError: true, ...more });
  return { ...entry, data: { ...entry.data, diagnostics: code ? [{ severity: "error", code, message: "x" }] : [] } };
};

for (const [read, rowsOf] of [["settled", timelineOf], ["live", live]]) test(`pi's calls: cut by a stop or a lost process, never one that failed, was refused or finished: ${read}`, () => {
  const rows = rowsOf([
    user("Go.", 0),
    calls("stopped", "lost", "failed", "error", "refused", "done"),
    ended("stopped", "aborted"), ended("lost", "interrupted"), ended("failed"), ended("error", "tool_error"),
    ended("refused", "blocked", { details: { "agentrun.refused": true } }),
    result("done", "bash", "ok", 3),
  ]);
  assert.deepEqual(marks(rows), {
    stopped: ["failed", true, undefined], lost: ["failed", true, undefined], failed: ["failed", undefined, undefined],
    error: ["failed", undefined, undefined], refused: ["failed", undefined, true], done: ["success", undefined, undefined],
  });
  // The row's own sentence agrees with its mark, and what the call had put out is still there to read.
  const said = (id) => rows.find((row) => row.kind === "tool_result" && row.tool_use_id === id);
  assert.match(said("stopped").summary, / interrupted$/);
  assert.doesNotMatch(said("stopped").summary, /failed/);
  assert.equal(said("stopped").tool_result_preview, "aborted");
  assert.match(said("failed").summary, / failed: no such file$/);
  const text = renderText(groupTimeline(rows));
  assert.match(text, /Ran 6 commands +2 interrupted, 3 failed, 1 ok/);
});

test("Codex's and Claude Code's calls, by how their record ended: interrupted alone says it, with no status when the run's end closed it", () => {
  const ends = { cut: "interrupted", open: "interrupted", failed: "failed", refused: "refused", done: "done" };
  const rows = timelineOf(piShaped(Object.entries(ends).flatMap(([callId, status]) => [
    { kind: JOURNAL.callStart, data: { callId, tool: "bash", input: { command: "make" } } },
    { kind: JOURNAL.callEnd, data: { callId, status, ...(callId === "open" ? { withRun: true } : { output: "said" }) } },
  ])));
  assert.deepEqual(marks(rows), {
    cut: ["failed", true, undefined], open: [null, true, undefined], failed: ["failed", undefined, undefined],
    refused: ["failed", undefined, true], done: ["success", undefined, undefined],
  });
  const cut = rows.find((row) => row.kind === "tool_result" && row.tool_use_id === "cut");
  assert.match(cut.summary, / interrupted$/);
  assert.equal(cut.tool_result_preview, "said");
});

test("a call left with no result when its run is over says it too", () => {
  assert.deepEqual(marks(timelineOf([user("Go.", 0), calls("left")], { settled: true })), { left: ["failed", true, undefined] });
});

test("a sub-agent a CLI harness started itself: cut off while it worked says it, one that failed or answered does not", () => {
  const child = (id, conversation, state, more = {}) => ({ kind: JOURNAL.child, id: conversation * 10, conversationId: 1, data: { id, conversation, title: `Look at ${id}`, state, ...more } });
  const rows = timelineOf(piShaped([
    child("cut", 2, "running"), child("cut", 2, "unknown"), child("failed", 3, "running"), child("failed", 3, "idle", { failed: true }),
    child("done", 4, "running"), child("done", 4, "idle"), child("working", 5, "running"),
  ].map((entry, index) => ({ ...entry, id: index + 1 }))));
  assert.deepEqual(marks(rows), { cut: ["failed", true, undefined], failed: ["failed", undefined, undefined], done: ["success", undefined, undefined] });
  assert.match(rows.find((row) => row.kind === "tool_result" && row.tool_use_id === "cut").summary, / interrupted$/);
});
