// A provider that refuses a pi run's answer on a safety policy (OpenAI's error code cyber_policy or bio_policy), on the
// run's real model route: as a Responses stream that ends response.failed, or as a 400. Either way the run fails
// moderated in the content-filter words, after the one refused request: the provider's words, which point the reader at
// an access program, are not the run's error.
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
