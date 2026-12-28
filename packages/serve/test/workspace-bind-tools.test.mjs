// A registry bound to a run (serve/src/workspace/run-tools.ts bindTools): the registry's tools the run names, as the
// kernel's HostTool an adapter's session takes, its answer rendered as a host tool's is (hostToolOf): the output, the
// failure's words, the diagnostics; a path in an error, a write's or an edit's answer named relative to the run's folder. The registry here is a stand-in over the run's own executors, shaped as the
// kernel's (run-adapters kernel/registry): its definitions, words and limits are not this test's.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { hostToolsOf } from "./host-tools-of.mjs";
import { localWorkspace } from "../dist/workspace/index.js";
import { bashTool, fileTools, piEnv } from "../dist/workspace/pi-env.js";
import { bindTools, runHands, runTools } from "../dist/workspace/run-tools.js";

const dirs = [];
after(() => { for (const dir of dirs) rmSync(dir, { recursive: true, force: true }); });
function scratch() {
  const dir = realpathSync(mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "agentrun-bind-tools-")));
  dirs.push(dir);
  const root = join(dir, "work");
  mkdirSync(root);
  writeFileSync(join(root, "a.txt"), "one\ntwo\n");
  return root;
}
/** A stand-in registry: definitions for the four host tools, each run by the run's own executor. */
function registryOf(run, calls = []) {
  const defs = ["read", "write", "edit", "bash"].map((name) => ({ name, description: `the ${name} tool`, parameters: { type: "object", properties: { [name]: {} } }, replaySafe: name === "read" }));
  return {
    list: () => defs,
    async invoke(name, args, call) {
      calls.push([name, args, call.hands === run.hands]);
      if (name === "boom") throw new Error(`boom at ${run.cwd}/x`);
      return run.executors[name](args, call);
    },
  };
}
const signal = () => new AbortController().signal;

test("bound: the registry's tools the run names, in the run's order, with their words, schema and replay; a name it has not is left out", async () => {
  const run = await runHands(localWorkspace(scratch()), undefined, { mode: 1, context: ctx });
  const tools = bindTools(run, registryOf(run), ["bash", "read", "web_fetch", "write"]);
  assert.deepEqual(tools.map((tool) => [tool.name, tool.replay, tool.description, tool.inputSchema]), [
    ["bash", "never", "the bash tool", { type: "object", properties: { bash: {} } }],
    ["read", "safe", "the read tool", { type: "object", properties: { read: {} } }],
    ["write", "never", "the write tool", { type: "object", properties: { write: {} } }],
  ]);
});

test("bound: a call's text is today's host tool's for the same call on the same files, a path named relative to the run's folder (bash on a Mode 2 run: a Mode 1 run with no computer has none)", async () => {
  const [left, right] = [scratch(), scratch()];
  const leftEnv = piEnv(localWorkspace(left), { cwd: left, env: { PATH: "/usr/bin:/bin" }, defaultTimeoutS: 120 });
  const today = Object.fromEntries(hostToolsOf({ env: async () => leftEnv }, ["read", "write", "edit", "bash"], ctx, new Map(), [...fileTools(), bashTool()]).map((tool) => [tool.name, tool]));
  const run = await runHands(localWorkspace(right), undefined, { mode: 1, context: ctx });
  // bash on Archil's exec (Mode 2), here over the same folder: its texts name no path.
  const shell = await runHands(localWorkspace(right), undefined, { mode: 2, context: ctx });
  const results = new Map();
  const bound = Object.fromEntries([
    ...bindTools(run, registryOf(run), ["read", "write", "edit"], { results }),
    ...bindTools(shell, registryOf(shell), ["bash"], { results }),
  ].map((tool) => [tool.name, tool]));
  const cases = [
    ["read", { path: "a.txt" }], ["read", { path: "nope.txt" }], ["read", { path: "../x" }], ["write", { path: "w.txt", content: "w" }],
    ["edit", { path: "a.txt", edits: [{ oldText: "two", newText: "2" }] }], ["edit", { path: "a.txt", edits: [{ oldText: "zzz", newText: "2" }] }],
    ["bash", { command: "echo hi" }], ["bash", { command: "echo out; exit 3" }], ["bash", { command: "echo before; sleep 30", timeout: 1 }],
  ];
  for (const [name, args] of cases) {
    // Each side names its own folder: the texts are compared with it taken out.
    const plain = (text, root) => text.replaceAll(root, "<folder>");
    const expected = await today[name].call(args, { callId: `l-${name}`, signal: signal() });
    const answered = await bound[name].call(args, { callId: `r-${name}-${JSON.stringify(args)}`, signal: signal() });
    // An edit that succeeded has its hunks beside today's answer, and no other call has any.
    const { hunks, ...actual } = answered;
    assert.equal(hunks !== undefined, name === "edit" && !answered.isError, `${name} ${JSON.stringify(args)}: hunks`);
    assert.deepEqual({ ...actual, text: plain(actual.text, right) }, { ...expected, text: plain(expected.text, left) }, `${name} ${JSON.stringify(args)}`);
    assert.deepEqual(results.get(`r-${name}-${JSON.stringify(args)}`), actual, "kept for the run's timeline by its call id");
  }
});

test("bound: a call reaches the registry with the run's hands, and a thrown failure is the answer's text, its path relative to the run's folder", async () => {
  const root = scratch();
  const run = await runHands(localWorkspace(root), undefined, { mode: 1, context: ctx });
  const calls = [];
  const registry = registryOf(run, calls);
  const tools = Object.fromEntries(bindTools(run, { ...registry, list: () => [...registry.list(), { name: "boom", description: "", parameters: {}, replaySafe: false }] }, ["read", "boom"]).map((tool) => [tool.name, tool]));
  const read = await tools.read.call({ path: "a.txt" }, { callId: "c1", signal: signal() });
  assert.equal(read.text, "one\ntwo\n");
  assert.deepEqual(calls.map(([name, , hands]) => [name, hands]), [["read", true]], "the registry is invoked with the run's hands");
  assert.deepEqual(await tools.boom.call({}, { callId: "c2", signal: signal() }), { text: "boom at x", isError: true }, "a thrown failure, its path relative to the run's folder");
});

/** The run's own registry and the tools bound to it, as a run takes them (runTools.hostTools). */
async function toolsOn(root, names = ["edit", "write"], mode = 1) {
  const run = await runTools(localWorkspace(root), undefined, { mode, context: ctx });
  return Object.fromEntries(run.hostTools(names).map((tool) => [tool.name, tool]));
}
const numbered = (count) => Array.from({ length: count }, (_, i) => `line ${i + 1}`).join("\n") + "\n";
const context = (from, to) => Array.from({ length: to - from + 1 }, (_, i) => ` line ${from + i}`);

test("an edit answers with its hunks beside its text, numbered as the file is: one edit, and two in one call", async () => {
  const root = scratch();
  writeFileSync(join(root, "n.txt"), numbered(30));
  const { edit } = await toolsOn(root);
  const one = await edit.call({ path: "n.txt", edits: [{ oldText: "line 12\n", newText: "twelve\nand a half\n" }] }, { callId: "e1", signal: signal() });
  assert.deepEqual(one, { text: "Successfully replaced 1 block(s) in n.txt.", isError: false, hunks: [{ oldStart: 8, oldLines: 9, newStart: 8, newLines: 10, lines: [...context(8, 11), "-line 12", "+twelve", "+and a half", ...context(13, 16)] }] });
  // The file is one line longer by now, so the second call's numbers are of the file as it stands.
  const two = await edit.call({ path: "n.txt", edits: [{ oldText: "line 3\n", newText: "three\n" }, { oldText: "line 25\n", newText: "" }] }, { callId: "e2", signal: signal() });
  assert.equal(two.text, "Successfully replaced 2 block(s) in n.txt.");
  assert.deepEqual(two.hunks, [
    { oldStart: 1, oldLines: 7, newStart: 1, newLines: 7, lines: [...context(1, 2), "-line 3", "+three", ...context(4, 7)] },
    { oldStart: 22, oldLines: 9, newStart: 22, newLines: 8, lines: [...context(21, 24), "-line 25", ...context(26, 29)] },
  ]);
});

test("an edit's hunks: no line for a file's missing last newline, and none at all for a patch past 4,000 characters, the text whole", async () => {
  const root = scratch();
  writeFileSync(join(root, "short.txt"), "a\nb");
  writeFileSync(join(root, "long.txt"), "a\n");
  const { edit } = await toolsOn(root);
  const short = await edit.call({ path: "short.txt", edits: [{ oldText: "b", newText: "c" }] }, { callId: "e1", signal: signal() });
  assert.deepEqual(short.hunks, [{ oldStart: 1, oldLines: 2, newStart: 1, newLines: 2, lines: [" a", "-b", "+c"] }]);
  const long = await edit.call({ path: "long.txt", edits: [{ oldText: "a", newText: "x".repeat(4_000) }] }, { callId: "e2", signal: signal() });
  assert.deepEqual(long, { text: "Successfully replaced 1 block(s) in long.txt.", isError: false });
});

test("a failed edit, a write and a bash call answer with no hunks", async () => {
  const root = scratch();
  const { edit, write } = await toolsOn(root);
  // bash on Archil's exec (Mode 2), over the same folder: a Mode 1 run with no computer has no shell.
  const { bash } = await toolsOn(root, ["bash"], 2);
  for (const [tool, args] of [[edit, { path: "a.txt", edits: [{ oldText: "zzz", newText: "2" }] }], [write, { path: "w.txt", content: "w" }], [bash, { command: "echo hi" }]]) {
    assert.equal((await tool.call(args, { callId: tool.name, signal: signal() })).hunks, undefined, tool.name);
  }
});
