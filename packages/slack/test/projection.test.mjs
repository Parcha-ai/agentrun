// A run's timeline read as what its thread shows (projection.ts): text streamed as it grows, never twice (a live row
// replaced by its committed row, a reconnect, a reset); tool calls as tasks; a wait and an end once each; a follow-up's
// stretch as a new one; and a run picked up after a restart showing only what came after the message that reached it.
import assert from "node:assert/strict";
import { test } from "node:test";
import { Projection, rest } from "../dist/index.js";

const at = (s) => new Date(Date.UTC(2026, 11, 4, 12, 0, s)).toISOString();
const row = (id, seq, kind, extra = {}) => ({ id, seq, kind, created_at: at(seq), text: null, summary: null, tool_name: null, tool_use_id: null, tool_status: null, ...extra });
const text = (id, seq, words, kind = "text_block") => row(id, seq, kind, { text: words });
const page = (status, rows, extra = {}) => ({ status, reset: false, rows, drop: [], final: false, next_after: 0, ...extra });

test("text streams as its rows grow, a live row's committed copy adds nothing, and the end comes once, at final", () => {
  const p = new Projection();
  assert.deepEqual(p.apply(page("working", [text("live", 1, "Looking")], { reset: true })), [{ kind: "text", text: "Looking" }]);
  assert.deepEqual(p.apply(page("working", [text("live", 1, "Looking at it")])), [{ kind: "text", text: " at it" }]);
  // The committed row replaces the live one: same words, nothing new.
  assert.deepEqual(p.apply(page("working", [text("t1", 2, "Looking at it")], { drop: ["live"] })), []);
  assert.deepEqual(p.apply(page("completed", [text("a1", 3, "Done: 3 issues.", "final_answer")])), [{ kind: "text", text: "\n\nDone: 3 issues." }]);
  assert.deepEqual(p.apply(page("completed", [], { final: true })), [{ kind: "end", status: "completed", streamed: "Looking at it\n\nDone: 3 issues.", answer: "Done: 3 issues." }]);
  assert.deepEqual(p.apply(page("completed", [], { final: true })), [], "a page read again ends nothing twice");
});

test("a reset (a server restart, a reconnect from scratch) repeats nothing already streamed", () => {
  const p = new Projection();
  p.apply(page("working", [text("t1", 1, "First part.")], { reset: true }));
  assert.deepEqual(p.apply(page("working", [text("t1", 1, "First part."), text("t2", 2, "Second.")], { reset: true })), [{ kind: "text", text: "\n\nSecond." }]);
});

test("tool calls are tasks: in progress at the call, complete or error at its result, each once", () => {
  const p = new Projection();
  const call = row("c1", 1, "tool_use", { tool_name: "web_fetch", tool_use_id: "call-1" });
  assert.deepEqual(p.apply(page("working", [call], { reset: true })), [{ kind: "task", id: "call-1", title: "web_fetch", status: "in_progress" }]);
  assert.deepEqual(p.apply(page("working", [call])), []);
  assert.deepEqual(p.apply(page("working", [row("r1", 2, "tool_result", { tool_name: "web_fetch", tool_use_id: "call-1", tool_status: "failed" })])), [{ kind: "task", id: "call-1", title: "web_fetch", status: "error" }]);
  // A call whose own row gets its status (its label once the result lands) completes the same way.
  const q = new Projection();
  q.apply(page("working", [row("c2", 1, "tool_use", { tool_name: "read", tool_use_id: "call-2" })]));
  assert.deepEqual(q.apply(page("working", [row("c2", 1, "tool_use", { tool_name: "read", tool_use_id: "call-2", tool_status: "success" })])), [{ kind: "task", id: "call-2", title: "read", status: "complete" }]);
});

test("a wait closes the stretch; the reply's stretch streams anew; a follow-up after the end ends again", () => {
  const p = new Projection();
  p.apply(page("working", [text("t1", 1, "Which region?")], { reset: true }));
  assert.deepEqual(p.apply(page("input_required", [])), [{ kind: "wait" }]);
  assert.deepEqual(p.apply(page("input_required", [])), [], "the same wait once");
  assert.deepEqual(p.apply(page("working", [row("u1", 2, "user_message", { text: "eu" }), text("t2", 3, "Using eu.", "final_answer")])), [{ kind: "text", text: "Using eu." }]);
  assert.equal(p.apply(page("completed", [], { final: true }))[0].kind, "end");
  assert.deepEqual(p.apply(page("working", [text("t3", 4, "Again.", "final_answer")])), [{ kind: "text", text: "Again." }]);
  assert.deepEqual(p.apply(page("completed", [], { final: true })), [{ kind: "end", status: "completed", streamed: "Again.", answer: "Again." }]);
});

test("a run picked up after a restart shows only rows after the message, and takes its first status as shown", () => {
  const since = Date.parse(at(10));
  const old = [text("t1", 1, "Old answer.", "final_answer")];
  const p = new Projection({ since, quiet: true });
  assert.deepEqual(p.apply(page("completed", old, { reset: true, final: true })), [], "the old end is not said again");
  assert.deepEqual(p.apply(page("working", [row("u2", 11, "user_message", { text: "more" }), text("t2", 12, "New answer.", "final_answer")])), [{ kind: "text", text: "New answer." }]);
  assert.deepEqual(p.apply(page("completed", [], { final: true })), [{ kind: "end", status: "completed", streamed: "New answer.", answer: "New answer." }]);
  // Its question, asked before the restart, is not asked again.
  const q = new Projection({ since, quiet: true });
  assert.deepEqual(q.apply(page("input_required", [text("t1", 1, "Which one?")], { reset: true })), []);
  // A stretch that already wrote after the message by the first page is shown, end and all.
  const r = new Projection({ since, quiet: true });
  assert.deepEqual(r.apply(page("completed", [...old, text("t9", 12, "Quick.", "final_answer")], { reset: true, final: true })), [{ kind: "text", text: "Quick." }, { kind: "end", status: "completed", streamed: "Quick.", answer: "Quick." }]);
});

test("rest: the stream ends on the whole answer, the timeline's cut row completed, nothing said twice", () => {
  const whole = `${"a".repeat(2000)}bcd`;
  assert.equal(rest("Intro\n\n" + "a".repeat(2000), "a".repeat(2000), whole), "bcd");
  assert.equal(rest("All of it.", "All of it.", "All of it."), "");
  assert.equal(rest("", undefined, "Only the answer."), "Only the answer.");
  assert.equal(rest("Working on it.", undefined, "The answer."), "\n\nThe answer.");
  assert.equal(rest("Anything.", "Anything.", null), "");
});
