// A call's preview is its own description where the agent gave one. The row says so, for the words can read like a command.
import assert from "node:assert/strict";
import { test } from "node:test";
import { rowCutsOnce, servedSince } from "../dist/store-reads/journal.js";
import { timelineOf, timelineReducer } from "../dist/timeline/index.js";
import { assistant, call, result, user } from "./timeline-lib-support.mjs";

const HELD = ["Wc3M", "hT8q", "Lz5N", "rB1v", "Xe6K", "pJ4d", "Ys9G", "fA2u"].join("");
const store = {};
store.origin = store;
let runs = 0;
const useOf = (args, name = "bash") => timelineOf([user("Go."), assistant([call("c1", name, args)]), result("c1", name, "ok")],
  rowCutsOnce(store, `run-${++runs}`, { values: [HELD] }, servedSince(store))).find((row) => row.kind === "tool_use");
const shown = (args, name) => { const row = useOf(args, name); return [row.tool_input_preview, row.tool_input_described, "tool_input_described" in row]; };

test("a described call says that its preview is the agent's words, and any other says nothing", () => {
  // Described by its own first line, it reads like the command itself.
  assert.deepEqual(shown({ command: "cd site\nrm -r old", description: "cd site" }), ["cd site", true, true]);
  assert.deepEqual(shown({ command: "cd site\nrm -r old" }), ["cd site\nrm -r old", undefined, false]);
  assert.deepEqual(shown({ command: "ls", description: "" }), ["ls", undefined, false]);
  assert.deepEqual(shown({ command: "ls", description: 7 }), ["ls", undefined, false]);
  assert.deepEqual(shown({ endpoint_id: "fal-ai/flux/dev" }, "mcp__fal__run_model").slice(1), [undefined, false]);
});

test("a held value in the description is covered, and arguments withheld whole are not called described", () => {
  assert.deepEqual(shown({ command: "ls", description: `Lists ${HELD}` }), ["Lists [redacted]", true, true]);
  assert.deepEqual(shown({ description: HELD.slice(0, 16), command: HELD.slice(16) }), ["[redacted]", undefined, false]);
});

test("a catalog tool's description is an argument like any other: a ticket's text", () => {
  for (const name of ["mcp__tracker__create_issue", "mcp:tracker/create_issue"]) assert.deepEqual(shown({ title: "Lamp", description: "The lamp is broken." }, name), ["The lamp is broken.", undefined, false], name);
});

test("a script's row that names the tools it called is not the agent's words any more", () => {
  const reducer = timelineReducer({ conversationId: 1 });
  reducer.apply([{ type: "message_end", entry: assistant([call("p", "codemode", { code: "...", description: "Counts the files" })]) }]);
  const script = () => reducer.rows().find((row) => row.tool_use_id === "p");
  assert.deepEqual([script().tool_input_preview, script().tool_input_described], ["Counts the files", true]);
  const { rows: changed } = reducer.apply([{ type: "tool_execution_start", toolCallId: "p/1", parentToolCallId: "p", toolName: "read", args: { path: "a" } }]);
  assert.deepEqual([script().tool_input_preview, "tool_input_described" in script()], ["tools.read", false]);
  // Who follows the run gets the row again without it.
  assert.ok(changed.some((row) => row.tool_use_id === "p" && !("tool_input_described" in row)));
});
