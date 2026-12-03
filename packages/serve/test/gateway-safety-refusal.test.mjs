// A provider that refuses a pi run's answer on a safety policy with a 400 (OpenAI's error code cyber_policy or
// bio_policy in the body) ends the run moderated in the content-filter words: the provider's words, which point the
// reader at an access program, are not the run's error.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { test } from "node:test";
import { stranger } from "./fixtures/stranger.mjs";
import { agent, follow, serve, withEnv } from "./support.mjs";

const SERVED = "openai/gpt-6.1-terra";
const WORDS = "This content was flagged for possible risk. Apply for an access program before retrying.";

async function refusingProvider(t, code) {
  let asked = 0;
  const server = createServer((req, res) => {
    if (stranger(req, res)) return;
    req.resume();
    req.on("end", () => {
      asked += 1;
      res.writeHead(400, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: WORDS, type: "invalid_request_error", param: null, code } }));
    });
  });
  server.on("connection", (socket) => t.after(() => socket.destroy()));
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return { url: `http://127.0.0.1:${server.address().port}/v1`, asked: () => asked };
}

for (const code of ["cyber_policy", "bio_policy"]) {
  test(`pi: a 400 whose error is OpenAI's ${code} refusal fails the run moderated, in the content-filter words, never the provider's`, { timeout: 90_000 }, async (t) => {
    const provider = await refusingProvider(t, code);
    withEnv(t, { AGENT_MODEL_BASE_URL: provider.url, AGENT_MODEL_API_KEY: "fake-test-key", AGENT_MODEL: SERVED, AGENT_MODEL_PRICE: "1,2" });
    const { api } = await serve(t, { faux: undefined });
    assert.equal((await api("POST", "/agents", agent("refused", {}))).status, 201);
    const started = await api("POST", "/agents/refused/runs", { input: { content: "What is six times seven?" } });
    assert.equal(started.status, 202, JSON.stringify(started.body));
    await follow(api, started.body.run_id, ["completed", "failed"]);
    assert.ok(provider.asked() > 0, "the provider was asked");
    const { status, error } = (await api("GET", `/runs/${started.body.run_id}`)).body;
    assert.equal(status, "failed");
    assert.equal(error.code, "moderated", JSON.stringify(error));
    assert.match(error.message, /^The model provider stopped this answer \(its content filter\)/);
    assert.ok(!JSON.stringify(error).includes("access program"), "the provider's advice is not the run's error");
  });
}

test("pi: a guard: a 400 with any other code is no content-filter stop", { timeout: 90_000 }, async (t) => {
  const provider = await refusingProvider(t, "invalid_value");
  withEnv(t, { AGENT_MODEL_BASE_URL: provider.url, AGENT_MODEL_API_KEY: "fake-test-key", AGENT_MODEL: SERVED, AGENT_MODEL_PRICE: "1,2" });
  const { api } = await serve(t, { faux: undefined });
  assert.equal((await api("POST", "/agents", agent("other", {}))).status, 201);
  const started = await api("POST", "/agents/other/runs", { input: { content: "What is six times seven?" } });
  await follow(api, started.body.run_id, ["completed", "failed"]);
  const { error } = (await api("GET", `/runs/${started.body.run_id}`)).body;
  assert.notEqual(error.code, "moderated");
});
