// An agy pane's timeline shows its conversation (store-reads/agy-conversation.ts): agy keeps it in a SQLite store, which
// the runner copies into the run's journal as the ACP state mirror's records (PANE_STATE), and the timeline reads the
// store from them in memory. A store here is written as agy writes one (its `steps` table, each step a protobuf, in WAL
// mode with the log not yet checkpointed) and taken by the mirror itself.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { STATE_BASE } from "@parcha/agentrun-harness-acp";
import { T0, userInput, call, response, CONVERSATION, agyHome, mirrored, converse } from "./agy-home.mjs";

const { openSqliteStore } = await import("../dist/store/sqlite/store.js");
const { runTimeline } = await import("../dist/store-reads/journal.js");
const { PANE_STATE } = await import("../dist/runner/pane-drivers.js");
const { KINDS } = await import("../dist/runner/journal-kinds.js");
const { agyToolName, agyTurns, protoFields } = await import("../dist/store-reads/agy-conversation.js");
const { agyCallKey, mcpCallKeyOf, ownTurns, paneTranscriptsKept } = await import("../dist/store-reads/pane-transcript.js");
const { forgetServed } = await import("../dist/store-view.js");

async function agyTimeline(t) {
  const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "agy-transcript-"));
  const store = await openSqliteStore({ dataDir: dir, role: "server" });
  t.after(async () => {
    await store.close().catch(() => {});
    rmSync(dir, { recursive: true, force: true });
  });
  await store.agents.create({ id: "agent-1", name: "Pane" }, { id: "rev-1", kind: "agentic", body: {} });
  await store.runs.create({ id: "run-1", agentId: "agent-1", revisionId: "rev-1" }, { body: { input: { content: "agy session" }, pane: "agy" } });
  return Object.assign((journal) => runTimeline(store, "run-1", ctx, { settled: true }, { entries: journal }), { store });
}

/** The pane's MCP server's call of agentrun.web_fetch, as the runner journals it (pane-mcp.ts). */
const webFetch = (id, s) => [
  { id, conversationId: 1, kind: KINDS.callStart, data: { callId: "agentrun-web_fetch-1", tool: "agentrun.web_fetch", input: { url: "https://example.com" }, at: T0 + s * 1000 } },
  { id: id + 1, conversationId: 1, kind: KINDS.callEnd, data: { callId: "agentrun-web_fetch-1", status: "done", output: "page", at: T0 + s * 1000 + 500 } },
];
const said = (rows) => rows.filter((row) => row.kind !== "usage").map((row) => `${row.kind}${row.tool_name ? ` ${row.tool_name}` : ""}${row.kind === "user_message" || row.kind === "final_answer" || row.kind === "text_block" ? ` ${row.text}` : ""}`);


test("an agy pane's timeline shows its conversation from the store the runner copied: the prompt, agy's own tool calls, the answer; the pane's MCP call once, as the runner journaled it", async (t) => {
  const { home, step } = agyHome(t);
  converse(step);
  const timeline = await agyTimeline(t);
  const rows = await timeline([...mirrored(home, 3), ...webFetch(100, 5)]);
  assert.deepEqual(said(rows), [
    "user_message Find the weather",
    "tool_use agentrun.web_fetch",
    "tool_result agentrun.web_fetch",
    "tool_use read_file",
    "tool_result read_file",
    "tool_use bash",
    "tool_result bash",
    "final_answer It is sunny.",
  ]);
  assert.equal(rows.find((row) => row.kind === "tool_use" && row.tool_name === "bash").summary, "Ran `echo hi`", "a sandbox command reads as pi's does");
  assert.ok(!JSON.stringify(rows).includes("mcp_agentrun_files"), "no row says the sandbox server's name");
  const failed = rows.find((row) => row.kind === "tool_result" && row.tool_name === "read_file");
  assert.equal(failed.tool_status, "failed");
  assert.equal(failed.tool_result_preview, "file does not exist");
  assert.ok(!JSON.stringify(rows).includes("THINKING-"), "agy's thinking is not on the timeline, as no reader's is");
  assert.ok(!JSON.stringify(rows).includes("checkpoint"), "a step that is no turn shows nothing");
  assert.ok(!JSON.stringify(rows).includes("BACKGROUND-OUTPUT"), "a tool step that answers no call of the conversation shows nothing");
});

test("an agy pane's conversation grows with each take: its rows keep their ids, and a store is kept once per file until the run is purged", async (t) => {
  const { home, step } = agyHome(t);
  step(14, userInput(1, "Say hi"));
  step(15, response(2, { text: "Hi." }));
  const timeline = await agyTimeline(t);
  const first = mirrored(home, 3);
  const early = await timeline(first);
  assert.deepEqual(said(early), ["user_message Say hi", "final_answer Hi."]);
  step(14, userInput(3, "Again"));
  step(15, response(4, { text: "Hi again." }));
  const later = await timeline([...first, ...mirrored(home, 3 + first.length, first.map((entry) => entry.data))]);
  assert.deepEqual(said(later), ["user_message Say hi", "final_answer Hi.", "user_message Again", "final_answer Hi again."]);
  for (const row of early.filter((each) => each.kind !== "usage")) assert.ok(later.some((each) => each.id === row.id && each.kind === row.kind), `${row.id} kept`);
  assert.deepEqual(paneTranscriptsKept(timeline.store), [`run-1\0${CONVERSATION}`]);
  forgetServed(timeline.store, "run-1");
  assert.deepEqual(paneTranscriptsKept(timeline.store), []);
});

test("an agy store that is no SQLite agy wrote, or a pane that copied none, shows the journal's rows as before", async (t) => {
  const timeline = await agyTimeline(t);
  const sha = "0".repeat(64);
  const broken = [
    { id: 3, conversationId: 1, kind: PANE_STATE, data: STATE_BASE },
    { id: 4, conversationId: 1, kind: PANE_STATE, data: { piece: sha, data: Buffer.from("not a database").toString("base64") } },
    { id: 5, conversationId: 1, kind: PANE_STATE, data: { path: CONVERSATION, sha256: sha, pieces: [sha] } },
  ];
  assert.deepEqual(said(await timeline([...broken, ...webFetch(100, 5)])), ["tool_use agentrun.web_fetch", "tool_result agentrun.web_fetch"]);
  assert.deepEqual(said(await timeline(webFetch(100, 5))), ["tool_use agentrun.web_fetch", "tool_result agentrun.web_fetch"]);
});

test("agy's name of an MCP server's tool, mcp_<server>_<tool>, keys as the runner's server.tool does, a tool's own __ too", () => {
  assert.equal(agyCallKey("mcp_agentrun_web_fetch"), mcpCallKeyOf("agentrun.web_fetch"));
  assert.equal(agyCallKey("mcp_github-tools_create_issue"), mcpCallKeyOf("github-tools.create_issue"));
  assert.equal(agyCallKey("mcp_github_find__issue"), mcpCallKeyOf("github.find__issue"));
  assert.equal(agyCallKey("read_file"), undefined);
  assert.equal(agyToolName("mcp_agentrun_files_bash"), "bash");
  assert.equal(agyToolName("mcp_agentrun_files_read"), "read");
  assert.equal(agyToolName("mcp_agentrun_web_fetch"), "mcp_agentrun_web_fetch", "another server's call keeps agy's name (the journal's row is the one shown)");
  assert.equal(agyToolName("read_file"), "read_file");
  // The call and its result are the runner's: dropped, where the other CLIs' reading would keep them.
  const turns = [
    { role: "assistant", text: "", calls: [{ type: "toolCall", id: "c1", name: "mcp_github_find__issue", arguments: {} }], at: 1 },
    { role: "toolResult", callId: "c1", name: "mcp_github_find__issue", text: "#1", isError: false, at: 2 },
  ];
  assert.deepEqual(ownTurns(turns, new Set(["github.find__issue"]), agyCallKey), []);
  assert.equal(ownTurns(turns, new Set(["github.find__issue"])).length, 2);
});

test("a step's protobuf that runs past its end reads as none, never a turn of other bytes", () => {
  assert.equal(protoFields(Buffer.from([0x0a, 0x05, 0x61])), undefined);
  assert.equal(protoFields(Buffer.from([0x08, 0xff])), undefined);
  assert.deepEqual(agyTurns([{ step_type: 14, step_payload: Buffer.from([0xa2, 0x01, 0x09]), metadata: null }]), []);
});
