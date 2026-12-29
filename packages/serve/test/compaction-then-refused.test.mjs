// A CLI's own compaction in the MIDDLE of a tool loop, then a refused request: neither the summary nor anything after it
// reads as the model's answer on the Timeline. A host counts a turn's answer rows, so a later CLI that saved its summary,
// or the refusal, as one must fail here. Real pinned CLIs, stand-in providers on loopback: no network.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { test } from "node:test";
import { verifyClaudeAgent } from "@parcha/agentrun-harness-claude";
import { verifyCodexBinary } from "../../run-adapters-codex/dist/verify.js";
import { fakeAnthropic } from "@parcha/agentrun-harness-claude/testing";
import { findCodex } from "../../run-adapters-codex/dist/binary.js";
import { agent, follow, serve } from "./support.mjs";

const unmet = (check) => { try { const out = check(); return out instanceof Error ? out.message : false; } catch (error) { return error.message; } };
const skip = (problem, require) => (process.env[require] === "1" ? false : problem);
const found = findCodex();
const noClaude = skip(unmet(() => verifyClaudeAgent({})), "AGENTRUN_CLAUDE_AGENT_REQUIRE_BINARY");
const noCodex = skip(unmet(() => verifyCodexBinary(found)), "AGENTRUN_CODEX_REQUIRE_BINARY");

const KINDS = new Set(["thinking", "text_block", "final_answer", "tool_use"]);
const isWork = (r) => KINDS.has(r.kind) && r.agent_label !== "learning" && r.source !== "user_shell" && !r.id.includes(":live:");
const END = ["completed", "failed", "input_required", "paused"];

async function timeline(api, id) {
  const view = new Map();
  let after = 0;
  for (;;) {
    const { status, body } = await api("GET", `/runs/${id}/timeline?wait_ms=0${after ? `&after=${after}` : ""}`);
    assert.equal(status, 200, JSON.stringify(body));
    if (body.reset) view.clear();
    for (const gone of body.drop) view.delete(gone);
    for (const row of body.rows) view.set(row.id, row);
    after = body.next_after;
    if (!body.has_more) break;
  }
  return [...view.values()].sort((a, b) => a.seq - b.seq);
}

function env(t, more) {
  const saved = { ...process.env };
  t.after(() => {
    for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
    Object.assign(process.env, saved);
  });
  delete process.env.AGENT_MODEL_BASE_URL;
  Object.assign(process.env, more);
}

const CLAUDE = "claude-haiku-4-5";

const isCompaction = (path, body) => path.includes("compact") || /CONTEXT CHECKPOINT COMPACTION/.test(JSON.stringify(body.input?.at(-1) ?? ""));
const answers = (rows) => rows.filter(isWork);
function check(atCompaction, rows) {
  assert.ok(answers(atCompaction).length > 0, "the model answered before the compaction");
  const ids = new Set(atCompaction.map((r) => r.id));
  const late = answers(rows).filter((r) => !ids.has(r.id));
  assert.deepEqual(answers(rows).filter((r) => /SUMMARY-(MARK|THOUGHT)/.test(JSON.stringify(r))).map((r) => r.kind), [], "no answer row holds the summary");
  assert.deepEqual(late.map((r) => `${r.id} ${r.kind} ${r.summary}`), [], "nothing is saved as an answer after the compaction, the next request refused");
  assert.ok(rows.some((r) => r.kind === "error"), "the refusal's error row");
  assert.deepEqual(rows.filter((r) => /summariz/i.test(r.summary ?? "")).map((r) => [r.kind, r.summary, r.text ?? null]), [["phase", "Summarized older context", null]], "the summary is one step of the run, without its text");
}

test("claude: compaction in the middle of a tool loop, then refused", { timeout: 240_000, skip: noClaude }, async (t) => {
  let api, runId, atCompaction, steps = 0;
  const fake = await fakeAnthropic({ reply: async (request) => {
    if (/Respond with TEXT ONLY/.test(JSON.stringify(request.messages.at(-1).content))) {
      atCompaction ??= await timeline(api, runId);
      return { thinking: "SUMMARY-THOUGHT", text: "<summary>SUMMARY-MARK of the work</summary>" };
    }
    if (atCompaction) return { error: { status: 422, type: "invalid_request_error", message: "The budget is spent (test)" } };
    steps += 1;
    if (steps > 12) return { text: "no compaction came" };
    return { text: `STEP-${steps} ${"word ".repeat(40_000)}`, tool: { name: "mcp__hands__web_fetch", input: { url: "http://127.0.0.1:1/x" } } };
  } });
  t.after(() => fake.close());
  env(t, { ANTHROPIC_API_KEY: `not-a-secret-${"anthropic"}`, ANTHROPIC_BASE_URL: fake.url, AGENT_MODEL: `anthropic/${CLAUDE}` });
  ({ api } = await serve(t, { faux: undefined }));
  assert.equal((await api("POST", "/agents", agent("c", { harness: "claude-agent", model: `anthropic/${CLAUDE}` }))).status, 201);
  const run = await api("POST", "/agents/c/runs", { input: { content: "Work in steps." } });
  assert.equal(run.status, 202, JSON.stringify(run.body));
  runId = run.body.run_id;
  await follow(api, runId, END, { deadlineMs: 200_000 });
  const rows = await timeline(api, runId);
  const status = (await api("GET", `/runs/${runId}`)).body.status;
  assert.ok(atCompaction, `it never compacted (${steps} steps, ${status})`);
  check(atCompaction, rows);
});

test("codex: compaction in the middle of a tool loop, then refused", { timeout: 180_000, skip: noCodex }, async (t) => {
  let api, runId, atCompaction;
  const server = createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    if (!/\/responses/.test(req.url)) return (res.writeHead(404), res.end("{}"));
    const body = JSON.parse(raw || "{}");
    const sse = (item, delta, input, first) => {
      const usage = { input_tokens: input, input_tokens_details: null, output_tokens: 10, output_tokens_details: null, total_tokens: input + 10 };
      const events = [{ type: "response.created", response: { id: "resp_1" } }, ...(first ? [{ type: "response.output_item.added", output_index: 0, item: { ...first, content: [] } }, { type: "response.output_text.delta", item_id: first.id, output_index: 0, content_index: 0, delta: first.content[0].text }, { type: "response.output_item.done", output_index: 0, item: first }] : []), { type: "response.output_item.added", output_index: 0, item: delta ? { ...item, content: [] } : item }, ...(delta ? [{ type: "response.output_text.delta", item_id: item.id, output_index: 0, content_index: 0, delta }] : []), { type: "response.output_item.done", output_index: 0, item }, { type: "response.completed", response: { id: "resp_1", status: "completed", usage } }];
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join(""));
    };
    const say = (text) => sse({ type: "message", role: "assistant", id: "msg_1", content: [{ type: "output_text", text }] }, text, 1000);
    if (isCompaction(req.url, body)) {
      atCompaction ??= await timeline(api, runId);
      return say("SUMMARY-MARK of the work");
    }
    if (atCompaction) {
      res.writeHead(422, { "content-type": "application/json" });
      return res.end(JSON.stringify({ error: { message: "The budget is spent (test)", type: "budget_exceeded", param: null, code: "422" } }));
    }
    // A call, its usage past the window: Codex compacts before it asks again.
    sse({ type: "function_call", id: "fc_1", call_id: "call_1", name: "update_plan", arguments: JSON.stringify({ plan: [{ step: "one", status: "in_progress" }] }) }, undefined, 5_000_000, { type: "message", role: "assistant", id: "msg_0", content: [{ type: "output_text", text: "Step one." }] });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => (server.closeAllConnections(), server.close(resolve))));
  env(t, { AGENT_MODEL_BASE_URL: `http://127.0.0.1:${server.address().port}`, AGENT_MODEL: "gpt-6.1-sol", AGENT_MODEL_API_KEY: `not-a-secret-${"gateway"}`, AGENT_MODEL_PRICE: "1,2,0.5" });
  ({ api } = await serve(t, { faux: undefined }));
  assert.equal((await api("POST", "/agents", agent("x", { harness: "codex" }))).status, 201);
  const run = await api("POST", "/agents/x/runs", { input: { content: "Work in steps." } });
  assert.equal(run.status, 202, JSON.stringify(run.body));
  runId = run.body.run_id;
  await follow(api, runId, END, { deadlineMs: 120_000 });
  const rows = await timeline(api, runId);
  const status = (await api("GET", `/runs/${runId}`)).body.status;
  assert.ok(atCompaction, `it never compacted (${status})`);
  check(atCompaction, rows);
});
