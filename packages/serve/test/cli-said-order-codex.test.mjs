// codex's record keeps the order its model said things in: on agentrun-harness-codex's stand-in for Codex's app-server (no
// Codex binary, no network: its model is a gateway on loopback), a turn that says a line, has its provider search the
// web, then says nothing has the search's call on the record after the line and no model text after it. The turn said
// nothing after its last call, so the run asks it once to go on; a turn that says nothing again fails the run with no
// answer. A code-mode `exec` whose script calls no host tool is on the record before the answer that follows it, so that
// turn answered.
import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { join } from "node:path";
import { test } from "node:test";
import { copyStandIn } from "../../run-adapters-codex/test/stand-in.mjs";
import { stranger } from "./fixtures/stranger.mjs";
import { agent, follow, journalOf, scratch, serve } from "./support.mjs";

const GATEWAY_KEY = `not-a-secret-${"gateway"}`;
/** The server's one message to a model whose turn ended with no answer. */
const CONTINUE = "Your last turn ended without an answer. If the task is not finished, finish it with your tools first. Then reply with your final answer.";

/** serve's gateway on loopback: every Responses request answered with `text` and its usage. */
async function gateway(t, text) {
  const server = createServer(async (req, res) => {
    if (stranger(req, res, { own: (path) => path.startsWith("/v1/") })) return;
    for await (const _ of req);
    const events = [{ type: "response.output_text.delta", delta: text }, { type: "response.completed", response: { usage: { input_tokens: 100, output_tokens: 10 } } }];
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end(`${events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join("")}data: [DONE]\n\n`);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return `http://127.0.0.1:${server.address().port}`;
}

/** serve's gateway on loopback for a code-mode model: a request with no script's output yet says a line and writes a
 *  script that calls no host tool (the stand-in runs `[]` and answers it at once); a later one answers in words, or with
 *  `silent` says nothing. */
async function scriptGateway(t, silent = false) {
  const server = createServer(async (req, res) => {
    if (stranger(req, res, { own: (path) => path.startsWith("/v1/") })) return;
    let body = "";
    for await (const chunk of req) body += chunk;
    const input = JSON.parse(body || "{}").input ?? [];
    const ran = input.some((item) => item.type === "custom_tool_call_output");
    const items = ran && silent ? [] : [
      { type: "message", id: "m1", role: "assistant", status: "completed", content: [{ type: "output_text", text: ran ? "It ran." : "Let me run it.", annotations: [] }] },
      ...(ran ? [] : [{ type: "custom_tool_call", id: "ctc_exec", call_id: "call_exec", name: "exec", input: "[]", status: "completed" }]),
    ];
    const events = [
      ...items.flatMap((item, index) => [...(item.type === "message" ? [{ type: "response.output_text.delta", item_id: item.id, output_index: index, content_index: 0, delta: item.content[0].text }] : []), { type: "response.output_item.done", output_index: index, item }]),
      { type: "response.completed", response: { id: "r1", object: "response", status: "completed", output: [], usage: { input_tokens: 10, output_tokens: 10 } } },
    ];
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end(events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return `http://127.0.0.1:${server.address().port}`;
}

/** The root's record as the said-nothing rule reads it: model messages (with their text), call starts, turn bounds. */
const recordOf = (entries) =>
  entries
    .filter((e) => e.conversationId === entries[0]?.conversationId)
    .map((e) => (e.kind === "agentrun.message" ? `message:${e.data?.role}:${JSON.stringify(String(e.data?.text ?? "").trim())}` : e.kind === "agentrun.call.start" ? `call:${e.data?.tool}` : e.kind === "agentrun.turn.start" ? "turn" : e.kind === "agentrun.turn.end" ? "end" : undefined))
    .filter(Boolean);

/** A record's first turn, up to its end, without the model messages that say nothing (the rule reads past them). */
const firstTurn = (record) => record.slice(0, record.indexOf("end") + 1).filter((entry) => entry !== 'message:model:""');

test("a codex turn of text, the provider's own web search, then nothing is asked once to go on, and fails with no answer when it says nothing again", { timeout: 180_000 }, async (t) => {
  const dir = await scratch(t);
  const standIn = join(dir, "codex-stand-in.mjs");
  await copyStandIn(standIn);
  // Turn by turn: a line, the search, nothing after it; then the continue's turn, which says nothing.
  const script = join(dir, "script.json");
  await writeFile(script, JSON.stringify(["search capital of France --before Let me search. --silent", "silent"]));
  const origin = await gateway(t, "Let me search.");
  const saved = { ...process.env };
  t.after(() => {
    for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
    Object.assign(process.env, saved);
  });
  Object.assign(process.env, {
    AGENTRUN_CODEX_STANDIN: "1",
    AGENTRUN_SERVE_CODEX_STANDIN: JSON.stringify({ command: process.execPath, args: [standIn], env: { FAKE_CODEX_MODEL: "remote", FAKE_CODEX_SCRIPT: script } }),
    AGENT_MODEL_BASE_URL: origin,
    AGENT_MODEL: "gpt-test",
    AGENT_MODEL_API_KEY: GATEWAY_KEY,
    AGENT_MODEL_PRICE: "1,2,0.5",
  });
  const { api, data } = await serve(t, { faux: undefined });
  assert.equal((await api("POST", "/agents", agent("searcher", { harness: "codex" }))).status, 201);
  const started = await api("POST", "/agents/searcher/runs", { input: { content: "Search, then answer." } });
  assert.equal(started.status, 202, JSON.stringify(started.body));
  const { rows } = await follow(api, started.body.run_id, ["completed", "failed"], { deadlineMs: 120_000 });
  const run = (await api("GET", `/runs/${started.body.run_id}`)).body;
  const record = recordOf(journalOf(data, started.body.run_id));
  assert.deepEqual(firstTurn(record), ['message:person:"Search, then answer."', "turn", 'message:model:"Let me search."', "call:web_search", "end"], `the line, then the search, then the turn's end: ${JSON.stringify(record)}`);
  assert.deepEqual([run.status, run.error?.code, run.error?.details], ["failed", "run_failed", { reason: "no_answer" }], JSON.stringify(run.error ?? run.result));
  assert.equal(rows.filter((row) => row.text === CONTINUE).length, 1, "asked once to go on");
});

test("a codex turn of text, a code-mode script that calls no host tool, then its answer has the script's call before the answer, and ends completed with no ask to go on", { timeout: 180_000 }, async (t) => {
  const standIn = join(await scratch(t), "codex-stand-in.mjs");
  await copyStandIn(standIn);
  const origin = await scriptGateway(t);
  const saved = { ...process.env };
  t.after(() => {
    for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
    Object.assign(process.env, saved);
  });
  Object.assign(process.env, {
    AGENTRUN_CODEX_STANDIN: "1",
    AGENTRUN_SERVE_CODEX_STANDIN: JSON.stringify({ command: process.execPath, args: [standIn], env: { FAKE_CODEX_MODEL: "responses" } }),
    AGENT_MODEL_BASE_URL: origin,
    AGENT_MODEL: "gpt-test",
    AGENT_MODEL_API_KEY: GATEWAY_KEY,
    AGENT_MODEL_PRICE: "1,2,0.5",
  });
  const { api, data } = await serve(t, { faux: undefined });
  assert.equal((await api("POST", "/agents", agent("scripter", { harness: "codex" }))).status, 201);
  const started = await api("POST", "/agents/scripter/runs", { input: { content: "Run it, then answer." } });
  assert.equal(started.status, 202, JSON.stringify(started.body));
  const { rows } = await follow(api, started.body.run_id, ["completed", "failed"], { deadlineMs: 120_000 });
  const run = (await api("GET", `/runs/${started.body.run_id}`)).body;
  const record = recordOf(journalOf(data, started.body.run_id));
  assert.deepEqual(firstTurn(record), ['message:person:"Run it, then answer."', "turn", 'message:model:"Let me run it."', "call:exec", 'message:model:"It ran."', "end"], `the line, the script, its answer, the turn's end: ${JSON.stringify(record)}`);
  assert.equal(run.status, "completed", JSON.stringify(run.error ?? run.result));
  assert.equal(rows.filter((row) => row.text === CONTINUE).length, 0, "never asked to go on");
});

test("a codex turn of text, a code-mode script, then nothing, its words told late, is asked once to go on, and fails with no answer when it says nothing again", { timeout: 180_000 }, async (t) => {
  const standIn = join(await scratch(t), "codex-stand-in.mjs");
  await copyStandIn(standIn);
  const origin = await scriptGateway(t, true);
  const saved = { ...process.env };
  t.after(() => {
    for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
    Object.assign(process.env, saved);
  });
  Object.assign(process.env, {
    AGENTRUN_CODEX_STANDIN: "1",
    AGENTRUN_SERVE_CODEX_STANDIN: JSON.stringify({ command: process.execPath, args: [standIn], env: { FAKE_CODEX_MODEL: "responses", FAKE_CODEX_TELL_MS: "400" } }),
    AGENT_MODEL_BASE_URL: origin,
    AGENT_MODEL: "gpt-test",
    AGENT_MODEL_API_KEY: GATEWAY_KEY,
    AGENT_MODEL_PRICE: "1,2,0.5",
  });
  const { api, data } = await serve(t, { faux: undefined });
  assert.equal((await api("POST", "/agents", agent("scripter", { harness: "codex" }))).status, 201);
  const started = await api("POST", "/agents/scripter/runs", { input: { content: "Run it, then answer." } });
  assert.equal(started.status, 202, JSON.stringify(started.body));
  const { rows } = await follow(api, started.body.run_id, ["completed", "failed"], { deadlineMs: 120_000 });
  const run = (await api("GET", `/runs/${started.body.run_id}`)).body;
  const record = recordOf(journalOf(data, started.body.run_id));
  assert.deepEqual(firstTurn(record), ['message:person:"Run it, then answer."', "turn", 'message:model:"Let me run it."', "call:exec", "end"], `the line, the script, the turn's end: ${JSON.stringify(record)}`);
  assert.deepEqual([run.status, run.error?.details], ["failed", { reason: "no_answer" }], JSON.stringify(run.error ?? run.result));
  assert.equal(rows.filter((row) => row.text === CONTINUE).length, 1, "asked once to go on");
});
