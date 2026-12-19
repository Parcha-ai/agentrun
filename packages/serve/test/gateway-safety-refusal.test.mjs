// A provider that refuses a pi run's answer on a safety policy, on the run's real model route: OpenAI's error code
// (cyber_policy or bio_policy) as a Responses stream that ends response.failed or as a 400, and Anthropic's refusal stop
// on the Messages API. Each way the run fails moderated in the content-filter words, after the one refused request: the
// provider's words, its own advice, are not the run's error.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { test } from "node:test";
import { stranger } from "./fixtures/stranger.mjs";
import { agent, follow, serve, withEnv } from "./support.mjs";

const SERVED = "openai/gpt-6.1-terra";
const WORDS = "This content was flagged for possible risk. Apply for an access program before retrying.";

/** A Responses stream that begins and then ends response.failed with `code`, as OpenAI refuses an answer mid-stream. */
function failedStream(res, code) {
  const event = (type, response) => `event: ${type}\ndata: ${JSON.stringify({ type, response })}\n\n`;
  res.writeHead(200, { "content-type": "text/event-stream" });
  res.end(event("response.created", { id: "resp_1", status: "in_progress", output: [] })
    + event("response.failed", { id: "resp_1", status: "failed", error: { code, message: WORDS }, usage: null }));
}

/** A 400 whose body's error carries `code`, as OpenAI refuses a request before answering. */
function refused400(res, code) {
  res.writeHead(400, { "content-type": "application/json" });
  res.end(JSON.stringify({ error: { message: WORDS, type: "invalid_request_error", param: null, code } }));
}

async function refusingProvider(t, answer, code) {
  const asked = [];
  const server = createServer((req, res) => {
    if (stranger(req, res)) return;
    req.resume();
    req.on("end", () => {
      asked.push(`${req.method} ${req.url}`);
      answer(res, code);
    });
  });
  server.on("connection", (socket) => t.after(() => socket.destroy()));
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return { url: `http://127.0.0.1:${server.address().port}/v1`, asked };
}

async function runAgainst(t, provider) {
  withEnv(t, { AGENT_MODEL_BASE_URL: provider.url, AGENT_MODEL_API_KEY: "fake-test-key", AGENT_MODEL: SERVED, AGENT_MODEL_PRICE: "1,2" });
  const { api } = await serve(t, { faux: undefined });
  assert.equal((await api("POST", "/agents", agent("refused", {}))).status, 201);
  const started = await api("POST", "/agents/refused/runs", { input: { content: "What is six times seven?" } });
  assert.equal(started.status, 202, JSON.stringify(started.body));
  await follow(api, started.body.run_id, ["completed", "failed"]);
  return (await api("GET", `/runs/${started.body.run_id}`)).body;
}

for (const [transport, answer] of [["a stream that ends response.failed", failedStream], ["a 400", refused400]]) {
  for (const code of ["cyber_policy", "bio_policy"]) {
    test(`pi: ${transport} with OpenAI's ${code} refusal fails the run moderated, in the content-filter words, never the provider's, after one request`, { timeout: 90_000 }, async (t) => {
      const provider = await refusingProvider(t, answer, code);
      const { status, error } = await runAgainst(t, provider);
      assert.deepEqual(provider.asked, ["POST /v1/responses"], "the refused request is the only one, on the Responses wire");
      assert.equal(status, "failed");
      assert.equal(error.code, "moderated", JSON.stringify(error));
      assert.match(error.message, /^The model provider stopped this answer \(its content filter\)/);
      assert.ok(!JSON.stringify(error).includes("access program"), "the provider's advice is not the run's error");
    });
  }
  test(`pi: a guard: ${transport} with any other code is no content-filter stop`, { timeout: 90_000 }, async (t) => {
    const provider = await refusingProvider(t, answer, "server_error");
    const { error } = await runAgainst(t, provider);
    assert.ok(provider.asked.length > 0, "the provider was asked");
    assert.notEqual(error.code, "moderated", JSON.stringify(error));
  });
}

// Anthropic's refusal of an answer on the Messages API: a stream that answers 200 and ends its message with stop_reason
// "refusal", the provider's explanation in its stop_details. It carries no error code, and its words are the provider's
// own, so the run's end is read from the stop, never from the words: the run fails moderated in the content-filter words.
const CLAUDE = "anthropic/claude-sonnet-5-5";
const EXPLAINED = "This request was declined. See the provider's usage policies for what it does not help with.";

/** A Messages stream that starts an answer and ends it on `stop` (with the provider's explanation for a refusal). */
function messagesStream(res, stop) {
  const event = (type, data) => `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`;
  res.writeHead(200, { "content-type": "text/event-stream" });
  res.end(event("message_start", { message: { id: "msg_1", type: "message", role: "assistant", model: "claude-sonnet-5-5", content: [], stop_reason: null, usage: { input_tokens: 12, output_tokens: 1 } } })
    + event("message_delta", { delta: { stop_reason: stop, stop_sequence: null, ...(stop === "refusal" ? { stop_details: { explanation: EXPLAINED } } : {}) }, usage: { output_tokens: 1 } })
    + event("message_stop", {}));
}

/** An overloaded error on the Messages API: a provider's capacity, no refusal. */
function overloaded(res) {
  res.writeHead(529, { "content-type": "application/json" });
  res.end(JSON.stringify({ type: "error", error: { type: "overloaded_error", message: "Overloaded" } }));
}

async function claudeRunAgainst(t, provider) {
  withEnv(t, { AGENT_MODEL_BASE_URL: provider.url, AGENT_MODEL_API_KEY: "fake-test-key", AGENT_MODEL: CLAUDE, AGENT_MODEL_PRICE: "1,2" });
  const { api } = await serve(t, { faux: undefined });
  assert.equal((await api("POST", "/agents", agent("declined", {}))).status, 201);
  const started = await api("POST", "/agents/declined/runs", { input: { content: "What is six times seven?" } });
  assert.equal(started.status, 202, JSON.stringify(started.body));
  await follow(api, started.body.run_id, ["completed", "failed"]);
  const run = (await api("GET", `/runs/${started.body.run_id}`)).body;
  const rows = (await api("GET", `/runs/${started.body.run_id}/timeline`)).body.rows ?? [];
  return { run, errors: rows.filter((r) => r.kind === "error").map((r) => r.text) };
}

test("pi: Anthropic's refusal on the Messages API, explained in its own words, fails the run moderated, after one request; the Timeline keeps the provider's", { timeout: 90_000 }, async (t) => {
  const provider = await refusingProvider(t, (res) => messagesStream(res, "refusal"), null);
  const { run, errors } = await claudeRunAgainst(t, provider);
  assert.deepEqual(provider.asked.map((asked) => asked.split("?")[0]), ["POST /v1/messages"], "the refused request is the only one, on the Messages wire");
  assert.equal(run.status, "failed");
  assert.equal(run.error.code, "moderated", JSON.stringify(run.error));
  assert.match(run.error.message, /^The model provider stopped this answer \(its content filter\)/);
  assert.ok(!JSON.stringify(run.error).includes(EXPLAINED), "the provider's explanation is not the run's error");
  assert.ok(errors.some((text) => text?.includes(EXPLAINED)), `the provider's words on the Timeline: ${JSON.stringify(errors)}`);
});

/** A Messages stream whose answer is a call of a tool the agent does not have: pi answers it and asks again. */
function toolCallStream(res) {
  const event = (type, data) => `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`;
  res.writeHead(200, { "content-type": "text/event-stream" });
  res.end(event("message_start", { message: { id: "msg_0", type: "message", role: "assistant", model: "claude-sonnet-5-5", content: [], stop_reason: null, usage: { input_tokens: 12, output_tokens: 1 } } })
    + event("content_block_start", { index: 0, content_block: { type: "tool_use", id: "toolu_1", name: "no_such_tool", input: {} } })
    + event("content_block_delta", { index: 0, delta: { type: "input_json_delta", partial_json: "{}" } })
    + event("content_block_stop", { index: 0 })
    + event("message_delta", { delta: { stop_reason: "tool_use", stop_sequence: null }, usage: { output_tokens: 3 } })
    + event("message_stop", {}));
}

test("pi: the turn's newest answer decides: a tool call, then Anthropic's refusal, fails the run moderated after two requests", { timeout: 90_000 }, async (t) => {
  let answered = 0;
  const provider = await refusingProvider(t, (res) => (answered++ === 0 ? toolCallStream(res) : messagesStream(res, "refusal")), null);
  const { run } = await claudeRunAgainst(t, provider);
  assert.deepEqual(provider.asked.map((asked) => asked.split("?")[0]), ["POST /v1/messages", "POST /v1/messages"], "the tool call's answer, then the refused one");
  assert.equal(run.status, "failed");
  assert.equal(run.error.code, "moderated", JSON.stringify(run.error));
});

test("pi: a guard: an overloaded Messages API is no content-filter stop", { timeout: 90_000 }, async (t) => {
  const provider = await refusingProvider(t, overloaded, null);
  const { run } = await claudeRunAgainst(t, provider);
  assert.ok(provider.asked.length > 0, "the provider was asked");
  assert.notEqual(run.error?.code, "moderated", JSON.stringify(run.error));
});
