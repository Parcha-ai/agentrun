// GET /runs/{id}/changes: what a run's edits and writes changed, step by step (run-changes.ts), over its served Timeline.
import assert from "node:assert/strict";
import { test } from "node:test";
import { CHANGED_FILES_MAX, changesIn, STEP_PATCH_CHARS } from "../dist/run-changes.js";
import { timelineOf } from "../dist/timeline/timeline.js";
import { agent, follow, serve } from "./support.mjs";
import { assistant, call as called, result as answered, user } from "./timeline-lib-support.mjs";

const FAUX = new URL("./fixtures/faux-template-eval.mjs", import.meta.url).pathname;
const HELD = ["not", "a", "real", "key", "changes", "3f7b1c9e52d0"].join("-");
process.env.AGENTRUN_TEST_CHANGES_API_KEY = HELD;

let made = 0;
/** A call's two rows, as a timeline with each call whole serves them. */
const call = (tool_name, tool_input, result = {}) => {
  const tool_use_id = `call-${++made}`;
  return [
    { kind: "tool_use", conversation_id: 0, tool_use_id, tool_name, ...(tool_input ? { tool_input } : {}) },
    ...(result ? [{ kind: "tool_result", conversation_id: 0, tool_use_id, tool_name, tool_status: "success", ...result }] : []),
  ];
};
const stepsOf = async (...calls) => (await changesIn(calls.flat())).files.flatMap((file) => file.steps.map(({ tool_use_id: _, ...step }) => step));

test("each step has its own numbers and patch, and the file their sums, however a harness names the tool", async () => {
  const calls = [
    call("write", { path: "lamp.txt", content: "a\nb\nc\n" }),
    call("edit", { path: "lamp.txt", edits: [{ oldText: "a\nb", newText: "a\nB\nb2" }, { oldText: "c", newText: "" }] }),
    call("mcp__hands__edit", { path: "lamp.txt", oldText: "B", newText: "bee" }),
    call("Edit", { file_path: "/work/shade.txt", old_string: "x\n", new_string: "x\ny\n" }),
    call("MultiEdit", { file_path: "/work/shade.txt", edits: [{ old_string: "y", new_string: "z" }] }),
  ];
  const { files, partial, more } = await changesIn(calls.flat());
  const ids = calls.map(([use]) => use.tool_use_id);
  assert.deepEqual({ partial, more }, { partial: false, more: 0 });
  assert.deepEqual(files, [
    { path: "lamp.txt", added: 6, removed: 3, steps: [
      { tool_use_id: ids[0], added: 3, removed: null, whole: true },
      { tool_use_id: ids[1], added: 2, removed: 2, whole: false, patch: "@@ -1,2 +1,3 @@\n a\n-b\n+B\n+b2\n@@ -1,1 +0,0 @@\n-c\n" },
      { tool_use_id: ids[2], added: 1, removed: 1, whole: false, patch: "@@ -1,1 +1,1 @@\n-B\n+bee\n" },
    ] },
    { path: "/work/shade.txt", added: 2, removed: 1, steps: [
      { tool_use_id: ids[3], added: 1, removed: 0, whole: false, patch: "@@ -1,1 +1,2 @@\n x\n+y\n" },
      { tool_use_id: ids[4], added: 1, removed: 1, whole: false, patch: "@@ -1,1 +1,1 @@\n-y\n+z\n" },
    ] },
  ]);
});

test("a line is the same line with either line break, and a piece's last line with or without one", async () => {
  assert.deepEqual(await stepsOf(call("edit", { path: "a", oldText: "one\r\ntwo\r\n", newText: "one\ntwo" })), [{ added: 0, removed: 0, whole: false, patch: "@@ -1,2 +1,2 @@\n one\n two\n" }]);
});

test("an edit whose texts are named old_text and new_text has its numbers", async () => {
  assert.deepEqual(await stepsOf(call("edit", { path: "a", old_text: "1", new_text: "2" })), [{ added: 1, removed: 1, whole: false, patch: "@@ -1,1 +1,1 @@\n-1\n+2\n" }]);
});

test("an edit's lone pair beside its list is counted with it, last, as the tool makes both", async () => {
  const list = [{ oldText: "a", newText: "A\nA2" }];
  const pair = { old_string: "c", new_string: "" };
  const { files } = await changesIn([
    call("edit", { path: "a", edits: list, ...pair }),
    call("edit", { path: "b", edits: JSON.stringify(list), oldText: "c", newText: "" }),
    call("edit", { path: "c", edits: list[0], ...pair }),
    call("edit", { path: "d", edits: list, old_string: "c...", new_string: "" }),
    call("edit", { path: "e", edits: '[{"oldText":"a...', ...pair }),
  ].flat());
  for (const file of files.slice(0, 3)) {
    assert.deepEqual([file.added, file.removed, file.steps[0].whole], [2, 2, false], file.path);
    assert.match(file.steps[0].patch, /\+A2\n@@ [^\n]+\n-c\n$/);
  }
  for (const file of files.slice(3)) assert.deepEqual([file.added, file.removed, file.steps[0].whole], [null, null, true], file.path);
});

test("a text cut or withheld gives no numbers, never those of its half, and takes no other step along", async () => {
  const unknown = { added: null, removed: null, whole: true };
  const good = { path: "a", oldText: "1", newText: "2" };
  const steps = await stepsOf(
    call("edit", good),
    call("edit", { path: "a", oldText: "1", newText: "2 and..." }),
    call("edit", { path: "a", edits: [{ oldText: "1", newText: "2" }, "..."] }),
    call("edit", { path: "a", oldText: "[redacted]", newText: "2" }),
    call("write", { path: "a", content: "long..." }),
    call("edit", good),
  );
  assert.deepEqual(steps.slice(1, 5), [unknown, unknown, unknown, unknown]);
  for (const step of [steps[0], steps[5]]) assert.deepEqual([step.added, step.removed, step.whole], [1, 1, false]);
});

test("only a call that worked counts, and what may have changed more is said", async () => {
  const edit = { path: "a", oldText: "1", newText: "2" };
  const said = async (...calls) => { const { files, partial } = await changesIn(calls.flat()); return [files.length, partial]; };
  assert.deepEqual(await said(call("read", { path: "a" }), call("ask_person", {})), [0, false]);
  assert.deepEqual(await said(call("edit", edit, { tool_status: "failed" })), [0, false], "a failed edit changed nothing");
  assert.deepEqual(await said(call("bash", { command: "rm a" }, { tool_status: "failed", refused: true })), [0, false], "a refused call never ran");
  assert.deepEqual(await said(call("edit", edit, { tool_status: "failed", interrupted: true })), [0, true]);
  assert.deepEqual(await said(call("edit", edit, null)), [0, true], "one still at work");
  assert.deepEqual(await said(call("bash", { command: "make" })), [0, true]);
  assert.deepEqual(await said(call("file_change", undefined)), [0, true]);
  assert.deepEqual(await said(call("edit", undefined)), [0, true], "its arguments withheld, so not even its file is known");
  assert.deepEqual(await said(call("mcp__notes__write", { path: "a", content: "x" })), [0, true], "another server's write is no file here");
});

test("past a bound the numbers stay and the patch goes, and files past the most are counted", async () => {
  const [big] = await stepsOf(call("edit", { path: "a", oldText: "x", newText: `${"y".repeat(STEP_PATCH_CHARS)}` }));
  assert.deepEqual(big, { added: 1, removed: 1, whole: false });
  const many = Array.from({ length: CHANGED_FILES_MAX + 2 }, (_, i) => call("write", { path: `f${i}`, content: "x" }));
  const all = await changesIn([...many, call("write", { path: `f${CHANGED_FILES_MAX}`, content: "again" })].flat());
  assert.deepEqual([all.files.length, all.more], [CHANGED_FILES_MAX, 2]);
  const late = await changesIn(call("edit", { path: "a", oldText: "1", newText: "2" }), 0);
  assert.deepEqual([late.files[0].steps[0].whole, late.files[0].steps[0].added], [true, null], "no time left to compare");
});

test("a read of the calls' arguments alone never cuts nor carries their output", () => {
  const cut = [];
  const rows = timelineOf([user("Run it."), assistant([called("c1", "write", { path: "a", content: "x" })]), answered("c1", "write", "the long output")],
    { settled: true, calls: { result: 1_000, noOutput: true, redact: (text) => (cut.push(text), text) } });
  assert.deepEqual(rows.find((row) => row.kind === "tool_use").tool_input, { path: "a", content: "x" });
  assert.equal("tool_result_text" in rows.find((row) => row.kind === "tool_result"), false);
  assert.deepEqual(cut, []);
});

test("served: a run's write and edit, a held value in it never shown, final once it is over, 404 for no run", { timeout: 180_000 }, async (t) => {
  const { api } = await serve(t, { faux: FAUX });
  assert.equal((await api("POST", "/agents", agent("writer", { tools: ["write", "edit"] }))).status, 201);
  const args = { path: "notes/{{env:AGENTRUN_TEST_CHANGES_API_KEY}}.md", content: "one\ntwo\n" };
  const edit = { path: args.path, edits: [{ oldText: "two", newText: "two, by {{env:AGENTRUN_TEST_CHANGES_API_KEY}}" }] };
  const started = await api("POST", "/agents/writer/runs", { input: { content: `Call write with ${JSON.stringify(args)}\nCall edit with ${JSON.stringify(edit)}\nAnswer:\nWrote it.` } });
  assert.equal(started.status, 202, JSON.stringify(started.body));
  await follow(api, started.body.run_id, ["completed", "failed"], { deadlineMs: 150_000 });
  const { status, body } = await api("GET", `/runs/${started.body.run_id}/changes`);
  assert.equal(status, 200, JSON.stringify(body));
  assert.equal(JSON.stringify(body).includes(HELD), false);
  assert.deepEqual([body.run_id, body.final, body.partial, body.more], [started.body.run_id, true, false, 0]);
  assert.equal(body.files.length, 1);
  const [{ path, added, removed, steps }] = body.files;
  assert.deepEqual([path, added, removed], ["notes/[redacted].md", 3, 1]);
  assert.deepEqual(steps.map(({ tool_use_id: _, ...step }) => step), [
    { added: 2, removed: null, whole: true },
    { added: 1, removed: 1, whole: false, patch: "@@ -1,1 +1,1 @@\n-two\n+two, by [redacted]\n" },
  ]);
  const rows = (await api("GET", `/runs/${started.body.run_id}/timeline`)).body.rows;
  assert.deepEqual(steps.map((step) => step.tool_use_id), rows.filter((row) => row.kind === "tool_use").map((row) => row.tool_use_id));
  assert.equal((await api("GET", "/runs/01890000-0000-7000-8000-000000000000/changes")).status, 404);
});
