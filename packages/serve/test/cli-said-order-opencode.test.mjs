// opencode's record keeps the order its model said things in, on the pinned `opencode serve` (no network: its model is a
// scripted Responses gateway on loopback). OpenCode says the model's text on its event stream 6-20 ms after the MCP call
// the same answer makes, while serve writes the call's start after its gate, 30-85 ms after the call arrives: the text said
// before the call is on the run's record before the call's start, and the text after the call after it. A turn of text, a
// call, then nothing has no model text after its last call's start, so the run asks it once to go on. These guard that
// margin: a gate fast enough to beat the stream, or an OpenCode that says the text later, puts the text after the call and
// fails them.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { test } from "node:test";
import { findOpenCode } from "../dist/harness-opencode/binary.js";
import { verifyOpenCodeBinary } from "../dist/harness-opencode/verify.js";
import { stranger } from "./fixtures/stranger.mjs";
import { agent, follow, journalOf, serve } from "./support.mjs";

const pinned = verifyOpenCodeBinary(findOpenCode());
const skip = pinned instanceof Error && process.env.AGENTRUN_OPENCODE_REQUIRE_BINARY !== "1" ? pinned.message : false;
const GATEWAY_KEY = `not-a-secret-${"gateway"}`;

/** One Responses stream: `text` as a message item, then `call` as a function call item, each when given. */
function answer(step, i) {
  const events = [{ type: "response.created", response: { id: `resp_${i}`, object: "response", created_at: 1, model: "gpt-test", status: "in_progress", output: [] } }];
  let index = 0;
  if (step.text) {
    const item = { type: "message", id: `msg_${i}`, role: "assistant", status: "completed", content: [{ type: "output_text", text: step.text, annotations: [] }] };
    events.push({ type: "response.output_item.added", output_index: index, item: { ...item, content: [] } });
    events.push({ type: "response.content_part.added", item_id: item.id, output_index: index, content_index: 0, part: { type: "output_text", text: "", annotations: [] } });
    events.push({ type: "response.output_text.delta", item_id: item.id, output_index: index, content_index: 0, delta: step.text });
    events.push({ type: "response.output_text.done", item_id: item.id, output_index: index, content_index: 0, text: step.text });
    events.push({ type: "response.output_item.done", output_index: index, item });
    index += 1;
  }
  if (step.call) {
    const item = { type: "function_call", id: `fc_${i}`, call_id: step.callId, name: step.call, arguments: JSON.stringify(step.args), status: "completed" };
    events.push({ type: "response.output_item.added", output_index: index, item: { ...item, arguments: "" } });
    events.push({ type: "response.function_call_arguments.delta", item_id: item.id, output_index: index, delta: item.arguments });
    events.push({ type: "response.output_item.done", output_index: index, item });
  }
  events.push({ type: "response.completed", response: { id: `resp_${i}`, object: "response", created_at: 1, model: "gpt-test", status: "completed", output: [], usage: { input_tokens: 100, output_tokens: 10, total_tokens: 110, input_tokens_details: { cached_tokens: 0 }, output_tokens_details: { reasoning_tokens: 0 } } } });
  return events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join("");
}

/** serve's gateway on loopback: request i answered by `script[i]`. */
async function gateway(t, script) {
  let i = 0;
  const server = createServer(async (req, res) => {
    if (stranger(req, res, { own: (path) => path.startsWith("/v1/") })) return;
    for await (const _ of req);
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end(answer(script[i] ?? { text: "spare" }, i++));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return `http://127.0.0.1:${server.address().port}`;
}

/** A run on the pinned OpenCode whose model answers `script`, reading a skill's file with read_skill_file: its view, its
 *  Timeline's rows and its record. */
async function ranOn(t, script) {
  const origin = await gateway(t, script);
  const saved = { ...process.env };
  t.after(() => {
    for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
    Object.assign(process.env, saved);
  });
  delete process.env.AGENTRUN_OPENCODE_STANDIN;
  Object.assign(process.env, { AGENT_MODEL_BASE_URL: origin, AGENT_MODEL: "gpt-test", AGENT_MODEL_API_KEY: GATEWAY_KEY, AGENT_MODEL_PRICE: "1,2,0.5" });
  const { api, data } = await serve(t, { faux: undefined });
  const skills = { "cite/SKILL.md": "---\nname: cite\ndescription: How to cite.\n---\nRead reference/sources.md.\n", "cite/reference/sources.md": "primary first\n" };
  assert.equal((await api("POST", "/agents", { ...agent("reader", { harness: "opencode", skills: ["cite"] }), skills })).status, 201);
  const run = await api("POST", "/agents/reader/runs", { input: { content: "Check, then answer." } });
  assert.equal(run.status, 202, JSON.stringify(run.body));
  const { rows } = await follow(api, run.body.run_id, ["completed", "failed"], { deadlineMs: 120_000 });
  const entries = journalOf(data, run.body.run_id);
  const record = entries
    .filter((e) => e.conversationId === entries[0]?.conversationId)
    .map((e) => (e.kind === "agentrun.message" ? `message:${e.data?.role}:${JSON.stringify(String(e.data?.text ?? "").trim())}` : e.kind === "agentrun.call.start" ? `call:${e.data?.tool}` : e.kind === "agentrun.turn.start" ? "turn" : e.kind === "agentrun.turn.end" ? "end" : undefined))
    .filter(Boolean);
  return { run: (await api("GET", `/runs/${run.body.run_id}`)).body, rows, record };
}

/** The server's one message to a model whose turn ended with no answer. */
const CONTINUE = "Your last turn ended without an answer. If the task is not finished, finish it with your tools first. Then reply with your final answer.";
/** A record's first turn, up to its end, without the model messages that say nothing (the rule reads past them). */
const firstTurn = (record) => record.slice(0, record.indexOf("end") + 1).filter((entry) => entry !== 'message:model:""');
const READ = { call: "hands_read_skill_file", args: { skill: "cite", path: "reference/sources.md" } };

test("an opencode turn of text, a host tool's call, then text keeps that order on the run's record", { skip, timeout: 240_000 }, async (t) => {
  const { record } = await ranOn(t, [{ text: "Let me check.", ...READ, callId: "call_read" }, { text: "Primary sources first." }]);
  assert.deepEqual(record, ['message:person:"Check, then answer."', "turn", 'message:model:"Let me check."', "call:read_skill_file", 'message:model:"Primary sources first."', "end"]);
});

test("an opencode turn of text, a host tool's call, then nothing has no model text after its last call's start: it is asked once to go on, and fails with no answer when it says nothing again", { skip, timeout: 240_000 }, async (t) => {
  const { run, rows, record } = await ranOn(t, [{ text: "Let me check.", ...READ, callId: "call_read" }, {}, {}, {}]);
  assert.deepEqual(firstTurn(record), ['message:person:"Check, then answer."', "turn", 'message:model:"Let me check."', "call:read_skill_file", "end"], `the text before the call is before its start, and no model text after it: ${JSON.stringify(record)}`);
  assert.deepEqual([run.status, run.error?.code, run.error?.details], ["failed", "run_failed", { reason: "no_answer" }], JSON.stringify(run.error ?? run.result));
  assert.equal(rows.filter((row) => row.text === CONTINUE).length, 1, "asked once to go on");
});
