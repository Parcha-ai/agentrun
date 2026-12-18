// A pane run's timeline shows the conversation its CLI wrote (store-reads/pane-transcript.ts): the transcript the runner
// mirrors into the run's journal (ROLLOUT entries), read by the importer's reader of that CLI, among the journal's own
// rows by time. A call the runner journaled itself (the pane's MCP tools) shows once, as the journal has it; a request's
// cost is never the transcript's; a pane that mirrored nothing its CLI's reader reads shows what it showed. (agy's
// conversation stores: agy-pane-transcript.test.mjs.)
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";

const { openSqliteStore } = await import("../dist/store/sqlite/store.js");
const { runTimeline } = await import("../dist/store-reads/journal.js");
const { ROLLOUT } = await import("../dist/runner/pane-drivers.js");
const { KINDS } = await import("../dist/runner/journal-kinds.js");
const { RUNNER_RECORDS } = await import("@parcha/agentrun-kernel");
const { codexThreadOf, mcpCallName, ownTurns, paneTranscriptsKept } = await import("../dist/store-reads/pane-transcript.js");
const { forgetServed } = await import("../dist/store-view.js");
const { traceFrom } = await import("../dist/runner/learning-end.js");
const { compilePrompt } = await import("../dist/learn/compile.js");
const { answerRowOf } = await import("../dist/runner/promotion.js");
const { answerOf: storedAnswerOf } = await import("../dist/store-view.js");

const T0 = Date.UTC(2026, 0, 1);
const at = (s) => new Date(T0 + s * 1000).toISOString();
const lines = (records) => records.map((record) => `${JSON.stringify(record)}\n`).join("");

// Claude Code's records, as its transcript (<project>/<session>.jsonl) holds them.
const claudeBase = (s) => ({ sessionId: "s1", cwd: "/workspace", isSidechain: false, timestamp: at(s) });
const claudeUser = (uuid, s, content) => ({ ...claudeBase(s), type: "user", uuid, message: { role: "user", content } });
const claudeAnswer = (uuid, s, msg, block) => ({ ...claudeBase(s), type: "assistant", uuid, requestId: `r-${msg}`, message: { id: msg, role: "assistant", model: "claude-x", content: [block], usage: { input_tokens: 10, output_tokens: 2 } } });

/** A pane run whose launch names `pane`, its timeline over `entries` (the journal, as the store reads it), with `options`. */
async function paneTimeline(t, pane, entries, options = {}) {
  const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "pane-transcript-"));
  const store = await openSqliteStore({ dataDir: dir, role: "server" });
  t.after(async () => {
    await store.close().catch(() => {});
    rmSync(dir, { recursive: true, force: true });
  });
  await store.agents.create({ id: "agent-1", name: "Pane" }, { id: "rev-1", kind: "agentic", body: {} });
  await store.runs.create({ id: "run-1", agentId: "agent-1", revisionId: "rev-1" }, { body: { input: { content: `${pane} session` }, pane } });
  return Object.assign((journal) => runTimeline(store, "run-1", ctx, { settled: true, ...options }, { entries: journal ?? entries }), { store });
}

const rollout = (id, path, text) => ({ id, conversationId: 1, kind: ROLLOUT, data: { path, text } });
/** The pane's MCP server's call of agentrun.web_fetch, as the runner journals it (pane-mcp.ts). */
const webFetch = (id, s) => [
  { id, conversationId: 1, kind: KINDS.callStart, data: { callId: "agentrun-web_fetch-1", tool: "agentrun.web_fetch", input: { url: "https://example.com" }, at: T0 + s * 1000 } },
  { id: id + 1, conversationId: 1, kind: KINDS.callEnd, data: { callId: "agentrun-web_fetch-1", status: "done", output: "page", at: T0 + s * 1000 + 500 } },
];
const said = (rows) => rows.filter((row) => row.kind !== "usage").map((row) => `${row.kind}${row.tool_name ? ` ${row.tool_name}` : ""}${row.kind === "user_message" || row.kind === "final_answer" || row.kind === "text_block" ? ` ${row.text}` : ""}`);

// Claude Code: a prompt, a Bash call and its result, a web_fetch through the pane's MCP server (journaled by the runner
// too), and the answer, mirrored in two pieces; a subagent's own file beside it.
const CLAUDE_FIRST = lines([claudeUser("u1", 1, "Find the weather"), claudeAnswer("a1", 2, "m1", { type: "tool_use", id: "toolu_1", name: "Bash", input: { command: "ls" } }), claudeUser("u2", 3, [{ type: "tool_result", tool_use_id: "toolu_1", content: "a.txt" }])]);
const CLAUDE_SECOND = lines([
  claudeAnswer("a2", 4, "m2", { type: "tool_use", id: "toolu_2", name: "mcp__agentrun__web_fetch", input: { url: "https://example.com" } }),
  claudeUser("u3", 6, [{ type: "tool_result", tool_use_id: "toolu_2", content: "page" }]),
  claudeAnswer("a3", 7, "m3", { type: "text", text: "It is sunny, says sk-pane-secret-0001." }),
]);
const CLAUDE_JOURNAL = [
  rollout(3, "-workspace/s1.jsonl", CLAUDE_FIRST),
  ...webFetch(4, 5),
  rollout(6, "-workspace/s1.jsonl", CLAUDE_SECOND),
  rollout(7, "-workspace/s1/subagents/agent-a.jsonl", lines([claudeUser("x1", 3, "the subagent's prompt")])),
];

test("a Claude Code pane's timeline shows its conversation from the mirrored transcript: the prompt, its own tool calls, the answer, among the journal's rows by time", async (t) => {
  const timeline = await paneTimeline(t, "claude", CLAUDE_JOURNAL, { redact: (text) => String(text).replaceAll("sk-pane-secret-0001", "[cut]") });
  const rows = await timeline();
  assert.deepEqual(said(rows), [
    "user_message Find the weather",
    "tool_use Bash",
    "tool_result Bash",
    // The pane's MCP call once, as the runner journaled it (its input and output redacted there), not the transcript's copy.
    "tool_use agentrun.web_fetch",
    "tool_result agentrun.web_fetch",
    "final_answer It is sunny, says [cut].",
  ]);
  assert.ok(!JSON.stringify(rows).includes("the subagent's prompt"), "a subagent's file is not the run's conversation");
  assert.ok(!JSON.stringify(rows).includes("sk-pane-secret-0001"), "the run's cut cuts the transcript's words too");
});

test("a pane's transcript rows keep their ids as the transcript grows, so a live page only gains rows", async (t) => {
  const timeline = await paneTimeline(t, "claude", CLAUDE_JOURNAL);
  const early = (await timeline(CLAUDE_JOURNAL.slice(0, 1))).filter((row) => row.kind !== "usage");
  const later = await timeline();
  assert.equal(early.length, 3);
  for (const row of early) assert.ok(later.some((each) => each.id === row.id && each.kind === row.kind), `${row.id} kept`);
});

test("a pi pane's timeline shows pi's session file; the transcript's own price is never the run's cost", async (t) => {
  const pi = lines([
    { type: "session", id: "pi-1", cwd: "/workspace", timestamp: at(0) },
    { type: "message", timestamp: at(1), message: { role: "user", content: "List the files", timestamp: T0 + 1000 } },
    { type: "message", timestamp: at(2), message: { role: "assistant", provider: "fixture", model: "fixture-model", content: [{ type: "toolCall", id: "call-1", name: "bash", arguments: { command: "ls" } }], stopReason: "toolUse", usage: { input: 10, output: 2, cacheRead: 0, cacheWrite: 0, totalTokens: 12, cost: { total: 5 } }, timestamp: T0 + 2000 } },
    { type: "message", timestamp: at(3), message: { role: "toolResult", toolCallId: "call-1", toolName: "bash", content: [{ type: "text", text: "a.txt" }], isError: false, timestamp: T0 + 3000 } },
    { type: "message", timestamp: at(4), message: { role: "assistant", provider: "fixture", model: "fixture-model", content: [{ type: "text", text: "One file: a.txt." }], stopReason: "stop", usage: { input: 20, output: 4, cacheRead: 0, cacheWrite: 0, totalTokens: 24, cost: { total: 5 } }, timestamp: T0 + 4000 } },
  ]);
  // The model proxy's booking of the session's two requests (pane-loop.ts), on the run's root.
  const booked = [1, 2].flatMap((turn) => [
    { id: 10 + turn * 2, conversationId: 1, kind: RUNNER_RECORDS.request, data: { turn, model: "fixture/fixture-model", at: at(turn * 2 - 1) } },
    { id: 11 + turn * 2, conversationId: 1, kind: RUNNER_RECORDS.turn, data: { turn, usd: 0.01, at: at(turn * 2) } },
  ]);
  const rows = await (await paneTimeline(t, "pi", [rollout(3, "--workspace--/2026-01-01T00-00-00_pi-1.jsonl", pi), ...booked]))();
  assert.deepEqual(said(rows), ["user_message List the files", "tool_use bash", "tool_result bash", "final_answer One file: a.txt."]);
  // The run's cost is its booking's: two requests the model proxy booked at $0.01 each, not pi's $5 each.
  const usage = rows.find((row) => row.kind === "usage");
  assert.equal(usage?.usage?.usd, 0.02, usage?.summary);
  assert.match(usage.summary, /\$0\.0200/);
});

test("a Codex pane's timeline shows its thread's rollout", async (t) => {
  const codex = lines([
    { type: "session_meta", timestamp: at(0), payload: { id: "thread-1", cwd: "/workspace", model_provider: "openai" } },
    { type: "turn_context", timestamp: at(1), payload: { model: "gpt-x", cwd: "/workspace" } },
    { type: "response_item", timestamp: at(2), payload: { type: "message", role: "user", content: [{ type: "input_text", text: "Say hi" }] } },
    { type: "response_item", timestamp: at(3), payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "Hi." }] } },
  ]);
  const rows = await (await paneTimeline(t, "codex", [rollout(3, "2026/01/01/rollout-2026-01-01T00-00-00-thread-1.jsonl", codex)]))();
  assert.deepEqual(said(rows), ["user_message Say hi", "final_answer Hi."]);
});

/** The rows of a sub-agent nested under call `callId`: its own conversation's, each naming that call as its parent. */
const nestedUnder = (rows, callId) => rows.filter((row) => row.parent_tool_use_id === callId && row.kind !== "usage");

test("a Claude Code pane's sub-agent is nested under the Agent call that started it: its own conversation, each row naming the call", async (t) => {
  const child = (uuid, s, content, role = "user") => ({ ...claudeBase(s), isSidechain: true, agentId: "a1", type: role, uuid, message: { role, content } });
  const parent = lines([
    claudeUser("u1", 1, "Count the files, with a helper"),
    claudeAnswer("a1", 2, "m1", { type: "tool_use", id: "toolu_agent", name: "Agent", input: { description: "Count files", prompt: "Count the files in /workspace." } }),
    claudeUser("u2", 9, [{ type: "tool_result", tool_use_id: "toolu_agent", content: [{ type: "text", text: "Two files." }, { type: "text", text: "agentId: a1 (use SendMessage with to: 'a1' to continue this agent)" }] }]),
    claudeAnswer("a2", 10, "m2", { type: "text", text: "The helper counted two files." }),
  ]);
  const sub = lines([
    child("c1", 3, "Count the files in /workspace."),
    { ...child("c2", 4, [{ type: "tool_use", id: "toolu_ls", name: "Bash", input: { command: "ls" } }], "assistant"), requestId: "r-c2", message: { id: "mc2", role: "assistant", model: "claude-x", content: [{ type: "tool_use", id: "toolu_ls", name: "Bash", input: { command: "ls" } }], usage: { input_tokens: 5, output_tokens: 1 } } },
    child("c3", 5, [{ type: "tool_result", tool_use_id: "toolu_ls", content: "a.txt b.txt" }]),
    { ...child("c4", 6, [], "assistant"), requestId: "r-c4", message: { id: "mc4", role: "assistant", model: "claude-x", content: [{ type: "text", text: "Two files." }], usage: { input_tokens: 5, output_tokens: 1 } } },
  ]);
  const rows = await (await paneTimeline(t, "claude", [rollout(3, "-workspace/s1.jsonl", parent), rollout(4, "-workspace/s1/subagents/agent-a1.jsonl", sub)]))();
  const top = rows.filter((row) => row.parent_tool_use_id === undefined && row.kind !== "usage");
  assert.deepEqual(top.map((row) => row.kind), ["user_message", "tool_use", "tool_result", "subagent_started", "subagent_completed", "final_answer"], "the parent's own rows, the sub-agent opened and closed under its call");
  const inner = nestedUnder(rows, "toolu_agent");
  assert.deepEqual(inner.map((row) => `${row.kind}${row.tool_name ? ` ${row.tool_name}` : ""}`), ["user_message", "tool_use Bash", "tool_result Bash", "final_answer"]);
  assert.equal(new Set(inner.map((row) => row.conversation_id)).size, 1, "one conversation of its own");
  assert.notEqual(inner[0].conversation_id, top[0].conversation_id, "never the parent's");
  assert.equal(rows.find((row) => row.kind === "subagent_started").summary, "Subagent: Count the files in /workspace.");
});

test("a Claude Code pane's linked helper: its task prompt is the model's, never the person's feedback in the learning trace or the compile's ask; the person's own follow-up is", async (t) => {
  const child = (uuid, s, content, role = "user") => ({ ...claudeBase(s), isSidechain: true, agentId: "a1", type: role, uuid, message: { role, content } });
  const parent = lines([
    claudeUser("u1", 1, "Count the files, with a helper"),
    claudeAnswer("a1", 2, "m1", { type: "tool_use", id: "toolu_agent", name: "Agent", input: { description: "Count files", prompt: "Always skip hidden files." } }),
    claudeUser("u2", 9, [{ type: "tool_result", tool_use_id: "toolu_agent", content: [{ type: "text", text: "Two files." }, { type: "text", text: "agentId: a1 (use SendMessage with to: 'a1' to continue this agent)" }] }]),
    claudeAnswer("a2", 10, "m2", { type: "text", text: "The helper counted two files." }),
    claudeUser("u3", 11, "Say the count as a number."),
    claudeAnswer("a3", 12, "m3", { type: "text", text: "2" }),
  ]);
  const sub = lines([
    child("c1", 3, "Always skip hidden files."),
    { ...child("c2", 4, [], "assistant"), requestId: "r-c2", message: { id: "mc2", role: "assistant", model: "claude-x", content: [{ type: "text", text: "Two files." }], usage: { input_tokens: 5, output_tokens: 1 } } },
  ]);
  const rows = await (await paneTimeline(t, "claude", [rollout(3, "-workspace/s1.jsonl", parent), rollout(4, "-workspace/s1/subagents/agent-a1.jsonl", sub)]))();
  assert.ok(nestedUnder(rows, "toolu_agent").some((row) => row.kind === "user_message" && row.text === "Always skip hidden files."), "the helper's prompt still shows, nested under its call");
  const trace = traceFrom(rows, []);
  assert.equal(trace.input, "Count the files, with a helper");
  assert.deepEqual(trace.feedback, ["Say the count as a number."], "only the person's own follow-up is feedback");
  const prompt = compilePrompt({ mode: "new", reference: "(the reference)", traces: [trace], tools: [], judges: false });
  assert.match(prompt, /Then the person said: Say the count as a number\./);
  assert.doesNotMatch(prompt, /Then the person said: Always skip hidden files/);
});

test("a Claude Code sub-agent no answered call names is left out, never shown as the person's words", async (t) => {
  const parent = lines([claudeUser("u1", 1, "Count the files"), claudeAnswer("a1", 2, "m1", { type: "tool_use", id: "toolu_agent", name: "Agent", input: { prompt: "Count the files in /workspace." } })]);
  const sub = lines([{ ...claudeUser("c1", 3, "Count the files in /workspace."), isSidechain: true }]);
  const rows = await (await paneTimeline(t, "claude", [rollout(3, "-workspace/s1.jsonl", parent), rollout(4, "-workspace/s1/subagents/agent-a1.jsonl", sub)]))();
  assert.deepEqual(said(rows).slice(0, 2), ["user_message Count the files", "tool_use Agent"]);
  assert.equal(rows.filter((row) => row.kind === "user_message").length, 1, "while its call has no result, the child's prompt is not shown as a message");
  assert.equal(new Set(rows.map((row) => row.conversation_id)).size, 1, "no conversation of the child's");
  assert.equal(rows.some((row) => row.kind === "subagent_started"), false);
});

test("a Claude Code sub-agent whose Agent call failed is left out: the timeline nests a child only under a result that is no error", async (t) => {
  const prompt = "Count the files in /workspace.";
  const failed = (text) => lines([
    claudeUser("u1", 1, "Count the files"),
    claudeAnswer("a1", 2, "m1", { type: "tool_use", id: "toolu_agent", name: "Agent", input: { prompt } }),
    claudeUser("u2", 9, [{ type: "tool_result", tool_use_id: "toolu_agent", is_error: true, content: text }]),
  ]);
  const sub = lines([{ ...claudeUser("c1", 3, prompt), isSidechain: true }, { ...claudeAnswer("c2", 4, "m2", { type: "text", text: "Partial." }), isSidechain: true }]);
  // Named by its agent id, and by its prompt alone.
  for (const text of ["Agent failed. agentId: a1", "Agent failed."]) {
    const rows = await (await paneTimeline(t, "claude", [rollout(3, "-workspace/s1.jsonl", failed(text)), rollout(4, "-workspace/s1/subagents/agent-a1.jsonl", sub)]))();
    assert.equal(rows.filter((row) => row.kind === "user_message").length, 1, `${text}: the child's prompt is not shown as a message`);
    assert.equal(rows.some((row) => (row.text ?? "").includes("Partial.")), false, `${text}: nor its partial answer`);
    assert.equal(new Set(rows.map((row) => row.conversation_id)).size, 1, `${text}: no conversation of the child's`);
  }
});

test("a Codex pane's child thread is nested under the parent's spawn_agent call, found by its session_meta's parent link and task path", async (t) => {
  const parent = lines([
    { type: "session_meta", timestamp: at(0), payload: { id: "thread-1", cwd: "/workspace", model_provider: "openai" } },
    { type: "turn_context", timestamp: at(1), payload: { model: "gpt-x", cwd: "/workspace" } },
    { type: "response_item", timestamp: at(2), payload: { type: "message", role: "user", content: [{ type: "input_text", text: "Count with a helper" }] } },
    { type: "response_item", timestamp: at(3), payload: { type: "function_call", name: "spawn_agent", namespace: "collaboration", call_id: "call_spawn", arguments: JSON.stringify({ task_name: "counter", message: "Count the files." }) } },
    { type: "response_item", timestamp: at(4), payload: { type: "function_call_output", call_id: "call_spawn", output: JSON.stringify({ task_name: "/root/counter" }) } },
    { type: "response_item", timestamp: at(9), payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "Two files." }] } },
  ]);
  // Codex 0.172's thread_spawn source: the parent thread, the depth and the child's task path.
  const childThread = lines([
    { type: "session_meta", timestamp: at(5), payload: { id: "thread-2", cwd: "/workspace", model_provider: "openai", source: { subagent: { thread_spawn: { parent_thread_id: "thread-1", depth: 1, agent_path: "/root/counter", agent_nickname: "Ada", agent_role: null } } } } },
    { type: "turn_context", timestamp: at(5), payload: { model: "gpt-x", cwd: "/workspace" } },
    { type: "response_item", timestamp: at(6), payload: { type: "message", role: "user", content: [{ type: "input_text", text: "Count the files." }] } },
    { type: "response_item", timestamp: at(7), payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "Two." }] } },
  ]);
  const rows = await (await paneTimeline(t, "codex", [rollout(3, "2026/01/01/rollout-2026-01-01T00-00-00-thread-1.jsonl", parent), rollout(4, "2026/01/01/rollout-2026-01-01T00-00-05-thread-2.jsonl", childThread)]))();
  const inner = nestedUnder(rows, "call_spawn");
  assert.deepEqual(inner.map((row) => `${row.kind} ${row.text ?? ""}`.trim()), ["user_message Count the files.", "final_answer Two."]);
  const top = rows.filter((row) => row.parent_tool_use_id === undefined && row.kind !== "usage");
  assert.deepEqual(top.map((row) => `${row.kind}${row.tool_name ? ` ${row.tool_name}` : ""}`), ["user_message", "tool_use spawn_agent", "tool_result spawn_agent", "subagent_started", "final_answer"], "a spawn's answer comes as its child starts: no completion said for it");
  assert.notEqual(inner[0].conversation_id, top[0].conversation_id);
});

test("a Codex child spawned after its parent thread resumed in a later rollout is nested under that rollout's spawn_agent call", async (t) => {
  const meta = (s, id, extra = {}) => ({ type: "session_meta", timestamp: at(s), payload: { id, cwd: "/workspace", model_provider: "openai", ...extra } });
  const ctx = (s) => ({ type: "turn_context", timestamp: at(s), payload: { model: "gpt-x", cwd: "/workspace" } });
  const item = (s, payload) => ({ type: "response_item", timestamp: at(s), payload });
  const first = lines([meta(0, "thread-1"), ctx(1), item(2, { type: "message", role: "user", content: [{ type: "input_text", text: "Hello" }] }), item(3, { type: "message", role: "assistant", content: [{ type: "output_text", text: "Hi." }] })]);
  const resumed = lines([meta(10, "thread-1"), ctx(11), item(12, { type: "message", role: "user", content: [{ type: "input_text", text: "Now count with a helper" }] }),
    item(13, { type: "function_call", name: "spawn_agent", namespace: "collaboration", call_id: "call_spawn", arguments: JSON.stringify({ task_name: "counter", message: "Count the files." }) }),
    item(14, { type: "function_call_output", call_id: "call_spawn", output: JSON.stringify({ task_name: "/root/counter" }) })]);
  const child = lines([meta(15, "thread-2", { source: { subagent: { thread_spawn: { parent_thread_id: "thread-1", depth: 1, agent_path: "/root/counter" } } } }), ctx(15),
    item(16, { type: "message", role: "user", content: [{ type: "input_text", text: "Count the files." }] }), item(17, { type: "message", role: "assistant", content: [{ type: "output_text", text: "Two." }] })]);
  const rows = await (await paneTimeline(t, "codex", [
    rollout(3, "2026/01/01/rollout-2026-01-01T00-00-00-thread-1.jsonl", first),
    rollout(4, "2026/01/01/rollout-2026-01-01T00-00-10-thread-1.jsonl", resumed),
    rollout(5, "2026/01/01/rollout-2026-01-01T00-00-15-thread-2.jsonl", child),
  ]))();
  assert.deepEqual(nestedUnder(rows, "call_spawn").map((row) => `${row.kind} ${row.text ?? ""}`.trim()), ["user_message Count the files.", "final_answer Two."]);
  // The child resumed in a later rollout of its own: both files are one child, nested under the one spawn.
  const again = lines([meta(20, "thread-2", { source: { subagent: { thread_spawn: { parent_thread_id: "thread-1", depth: 1, agent_path: "/root/counter" } } } }), ctx(20),
    item(21, { type: "message", role: "user", content: [{ type: "input_text", text: "Count them again." }] }), item(22, { type: "message", role: "assistant", content: [{ type: "output_text", text: "Still two." }] })]);
  const both = await (await paneTimeline(t, "codex", [
    rollout(3, "2026/01/01/rollout-2026-01-01T00-00-00-thread-1.jsonl", first),
    rollout(4, "2026/01/01/rollout-2026-01-01T00-00-10-thread-1.jsonl", resumed),
    rollout(5, "2026/01/01/rollout-2026-01-01T00-00-15-thread-2.jsonl", child),
    rollout(6, "2026/01/01/rollout-2026-01-01T00-00-20-thread-2.jsonl", again),
  ]))();
  const nested = nestedUnder(both, "call_spawn").filter((row) => row.kind === "user_message" || row.kind === "final_answer");
  assert.deepEqual(nested.map((row) => `${row.kind} ${row.text ?? ""}`.trim()), ["user_message Count the files.", "final_answer Two.", "user_message Count them again.", "final_answer Still two."]);
  assert.equal(new Set(nested.map((row) => row.conversation_id)).size, 1, "one child conversation");
  assert.ok(!both.some((row) => row.parent_tool_use_id === undefined && row.text === "Count them again."), "never at the top");
});

test("a Claude Code Agent call that failed and its retry of the same prompt: the retry's child is nested under the retry, the failed one's stays hidden, whichever file is read first", async (t) => {
  const prompt = "Count the files in /workspace.";
  const sidechain = (agent, s, text) => lines([{ ...claudeUser(`${agent}-1`, s, prompt), isSidechain: true, agentId: agent }, { ...claudeAnswer(`${agent}-2`, s + 1, `m-${agent}`, { type: "text", text }), isSidechain: true, agentId: agent }]);
  for (const failedText of ["Agent failed. agentId: a1", "Agent failed."]) {
    const parent = lines([
      claudeUser("u1", 1, "Count the files"),
      claudeAnswer("p1", 2, "m1", { type: "tool_use", id: "toolu_first", name: "Agent", input: { prompt } }),
      claudeUser("u2", 5, [{ type: "tool_result", tool_use_id: "toolu_first", is_error: true, content: failedText }]),
      claudeAnswer("p2", 6, "m2", { type: "tool_use", id: "toolu_retry", name: "Agent", input: { prompt } }),
      claudeUser("u3", 9, [{ type: "tool_result", tool_use_id: "toolu_retry", content: [{ type: "text", text: "Two files." }, { type: "text", text: "agentId: a2 (use SendMessage with to: 'a2' to continue this agent)" }] }]),
    ]);
    // The failed child's file is read first.
    const rows = await (await paneTimeline(t, "claude", [rollout(3, "-workspace/s1.jsonl", parent), rollout(4, "-workspace/s1/subagents/agent-a1.jsonl", sidechain("a1", 3, "Partial.")), rollout(5, "-workspace/s1/subagents/agent-a2.jsonl", sidechain("a2", 7, "Two."))]))();
    assert.deepEqual(nestedUnder(rows, "toolu_retry").map((row) => `${row.kind} ${row.text ?? ""}`.trim()), [`user_message ${prompt}`, "final_answer Two."], failedText);
    assert.deepEqual(nestedUnder(rows, "toolu_first"), [], `${failedText}: nothing under the failed call`);
    assert.equal(rows.some((row) => (row.text ?? "").includes("Partial.")), false, `${failedText}: the failed child stays hidden`);
    assert.equal(rows.filter((row) => row.kind === "user_message" && row.parent_tool_use_id === undefined).length, 1, `${failedText}: no child's prompt at the top`);
  }
});

test("a Claude Code agent run in the background is nested under its Agent call, which answered as it started: no completion said for it", async (t) => {
  const prompt = "Watch the logs.";
  const parent = lines([
    claudeUser("u1", 1, "Watch the logs in the background"),
    claudeAnswer("p1", 2, "m1", { type: "tool_use", id: "toolu_bg", name: "Agent", input: { prompt, run_in_background: true } }),
    claudeUser("u2", 3, [{ type: "tool_result", tool_use_id: "toolu_bg", content: [{ type: "text", text: "Async agent launched successfully. agentId: b1 (internal ID - do not mention to user. Use SendMessage with to: 'b1')" }] }]),
  ]);
  const sub = lines([{ ...claudeUser("b-1", 4, prompt), isSidechain: true, agentId: "b1" }, { ...claudeAnswer("b-2", 5, "m-b", { type: "text", text: "Watching." }), isSidechain: true, agentId: "b1" }]);
  const rows = await (await paneTimeline(t, "claude", [rollout(3, "-workspace/s1.jsonl", parent), rollout(4, "-workspace/s1/subagents/agent-b1.jsonl", sub)]))();
  assert.deepEqual(nestedUnder(rows, "toolu_bg").map((row) => `${row.kind} ${row.text ?? ""}`.trim()), [`user_message ${prompt}`, "final_answer Watching."]);
  assert.equal(rows.some((row) => row.kind === "subagent_started"), true);
  assert.equal(rows.some((row) => row.kind === "subagent_completed"), false);
});

test("a Claude Code pane whose background helper answers after the root: the learning trace's answer is the root's", async (t) => {
  const prompt = "Watch the logs.";
  const parent = lines([
    claudeUser("u1", 1, "Watch the logs in the background"),
    claudeAnswer("p1", 2, "m1", { type: "tool_use", id: "toolu_bg", name: "Agent", input: { prompt, run_in_background: true } }),
    claudeUser("u2", 3, [{ type: "tool_result", tool_use_id: "toolu_bg", content: [{ type: "text", text: "Async agent launched successfully. agentId: b1 (internal ID - do not mention to user. Use SendMessage with to: 'b1')" }] }]),
    claudeAnswer("p2", 4, "m2", { type: "text", text: "A helper is watching the logs." }),
  ]);
  const sub = lines([{ ...claudeUser("b-1", 5, prompt), isSidechain: true, agentId: "b1" }, { ...claudeAnswer("b-2", 6, "m-b", { type: "text", text: "The logs are quiet." }), isSidechain: true, agentId: "b1" }]);
  const rows = await (await paneTimeline(t, "claude", [rollout(3, "-workspace/s1.jsonl", parent), rollout(4, "-workspace/s1/subagents/agent-b1.jsonl", sub)]))();
  assert.equal(rows.findLast((row) => row.kind === "final_answer").text, "The logs are quiet.", "the helper's answer is the timeline's last");
  assert.equal(traceFrom(rows, []).answer, "A helper is watching the logs.");
});

/** `rollouts` written to run-1's journal in `store` under a claim, as the pane's mirror writes them. */
async function journaled(store, rollouts) {
  const claim = await store.claim("run-1", "runner-a");
  const journal = store.journal(claim);
  const writes = [{ type: "conversation", value: { id: 1 } }];
  for (const { kind, data } of rollouts) writes.push({ type: "entry", value: { id: await journal.mintId(), conversationId: 1, kind, data } });
  const result = await journal.commit([writes], () => {}, ctx);
  if (result.kind === "refused") throw result.refused;
  await store.release(claim).catch(() => {});
}

/** A Claude Code pane whose background helper answers after the root (`rootSays`; none: the root says nothing after it). */
const lateHelper = (rootSays) => {
  const prompt = "Watch the logs.";
  const parent = lines([
    claudeUser("u1", 1, "Watch the logs in the background"),
    claudeAnswer("p1", 2, "m1", { type: "tool_use", id: "toolu_bg", name: "Agent", input: { prompt, run_in_background: true } }),
    claudeUser("u2", 3, [{ type: "tool_result", tool_use_id: "toolu_bg", content: [{ type: "text", text: "Async agent launched successfully. agentId: b1 (internal ID - do not mention to user. Use SendMessage with to: 'b1')" }] }]),
    ...(rootSays ? [claudeAnswer("p2", 4, "m2", { type: "text", text: rootSays })] : []),
  ]);
  const sub = lines([{ ...claudeUser("b-1", 5, prompt), isSidechain: true, agentId: "b1" }, { ...claudeAnswer("b-2", 6, "m-b", { type: "text", text: "Helper-only answer." }), isSidechain: true, agentId: "b1" }]);
  return [rollout(3, "-workspace/s1.jsonl", parent), rollout(4, "-workspace/s1/subagents/agent-b1.jsonl", sub)];
};

test("a pane whose helper answers after the root: the answer an audit or a replay check reads (answerRowOf) and the stored run's (store-view answerOf) are the root's", async (t) => {
  const entries = lateHelper("Root answer.");
  const timeline = await paneTimeline(t, "claude", entries);
  await journaled(timeline.store, entries);
  const rows = await timeline();
  assert.equal(rows.findLast((row) => row.kind === "final_answer").text, "Helper-only answer.", "the helper's answer is the timeline's last");
  assert.equal((await answerRowOf(timeline.store, "run-1", ctx))?.text, "Root answer.");
  assert.equal(storedAnswerOf(rows), "Root answer.");
});

test("a pane only a helper answered: no run answer for an audit, a replay check or the stored run", async (t) => {
  const entries = lateHelper();
  const timeline = await paneTimeline(t, "claude", entries);
  await journaled(timeline.store, entries);
  const rows = await timeline();
  assert.ok(rows.some((row) => row.kind === "final_answer" && row.text === "Helper-only answer."), "the helper's answer is in the timeline");
  assert.equal(await answerRowOf(timeline.store, "run-1", ctx), null);
  assert.equal(storedAnswerOf(rows), null);
});

test("a Codex rollout's thread is read from its session_meta: its id, its parent and its task path", () => {
  assert.deepEqual(codexThreadOf(`${JSON.stringify({ type: "session_meta", payload: { id: "t2", source: { subagent: { thread_spawn: { parent_thread_id: "t1", agent_path: "/root/x" } } } } })}\n{}`), { id: "t2", parent: "t1", path: "/root/x" });
  assert.deepEqual(codexThreadOf(JSON.stringify({ type: "session_meta", payload: { id: "t3", parent_thread_id: "t1" } })), { id: "t3", parent: "t1" }, "an older rollout's top-level parent");
  assert.deepEqual(codexThreadOf(JSON.stringify({ type: "session_meta", payload: { id: "t1" } })), { id: "t1" });
  assert.deepEqual(codexThreadOf("not json"), {});
});

test("a pane that mirrored nothing its CLI's reader reads (an agy pane's is its stores, not a transcript), or a run that is no pane, shows the journal's rows as before", async (t) => {
  for (const pane of ["agy", undefined]) {
    const rows = await (await paneTimeline(t, pane, CLAUDE_JOURNAL))();
    assert.deepEqual(said(rows), ["tool_use agentrun.web_fetch", "tool_result agentrun.web_fetch"], String(pane));
  }
});

test("a transcript's MCP call is named as the runner journals it: server.tool", () => {
  assert.equal(mcpCallName("mcp__agentrun__web_fetch"), "agentrun.web_fetch");
  assert.equal(mcpCallName("mcp__github_tools__create_issue"), "github_tools.create_issue");
  assert.equal(mcpCallName("agentrun__web_search"), "agentrun.web_search");
  assert.equal(mcpCallName("agentrun.web_search"), "agentrun.web_search");
  assert.equal(mcpCallName("Bash"), undefined);
});

test("a pane's sessions are kept once per file, its newest read alone, and a purge of the run drops them", async (t) => {
  const timeline = await paneTimeline(t, "claude", CLAUDE_JOURNAL);
  await timeline(CLAUDE_JOURNAL.slice(0, 1));
  await timeline();
  // The file grew between the two reads: one entry for it, not one per size it had. (The subagent's file is read, and left
  // out of the timeline: no call of its parent's started it.)
  assert.deepEqual(paneTranscriptsKept(timeline.store), ["run-1\0-workspace/s1.jsonl", "run-1\0-workspace/s1/subagents/agent-a.jsonl"]);
  forgetServed(timeline.store, "run-1");
  assert.deepEqual(paneTranscriptsKept(timeline.store), [], "a purged run's conversation stays in no memory");
  // Read again after the purge, it is read from the journal again, whole.
  assert.ok(said(await timeline()).includes("final_answer It is sunny, says sk-pane-secret-0001."));
});

test("a transcript's MCP call whose CLI renamed the server's punctuation is still the runner's own: shown once", () => {
  const call = { id: "c1", name: "mcp__github_tools__create_issue", arguments: {} };
  const turns = [
    { role: "assistant", text: "", calls: [call] },
    { role: "toolResult", callId: "c1", text: "made" },
    { role: "assistant", text: "Done.", calls: [] },
  ];
  assert.deepEqual(ownTurns(turns, new Set(["github-tools.create_issue"])).map((turn) => turn.role), ["assistant"], "pi's copy and its result are dropped");
  assert.equal(ownTurns(turns, new Set(["other.create_issue"])).length, 3, "another server's call stays");
});
