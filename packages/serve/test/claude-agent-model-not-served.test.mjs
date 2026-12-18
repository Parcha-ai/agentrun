// A claude-agent run on a model its provider does not serve fails the way a pi run does: as its model's failure, with
// the model and the provider's 404 as data (details: reason model_error, status 404, model). Two shapes of the 404:
//  - the provider's words refuse the model: the model proxy ends the turn in its own words (the kernel's
//    modelRefusedWords, "… does not serve <model> (HTTP 404) …"), which stay as they are, and serve reads the status
//    from them;
//  - they do not (a 404 the proxy passes on as it came): the Claude CLI words any 404 as "There's an issue with the
//    selected model (…)", with no status, and the harness puts the status its result reports (api_error_status) in the
//    CLI's envelope, `API Error: 404 …`.
// The gateway is a loopback one (fixtures/faux-gateway.mjs) that answers the model's every request 404 in LiteLLM's
// words; the keys are dummies.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { test } from "node:test";
import { startFauxGateway } from "./fixtures/faux-gateway.mjs";
import { agent, follow, serve, withEnv } from "./support.mjs";

const NAMES = ["AGENT_MODEL_BASE_URL", "AGENT_MODEL", "AGENT_MODEL_API_KEY", "AGENT_MODEL_PRICE", "AGENT_MODEL_FAST", "AGENT_MODEL_STRONG", "AGENT_MODEL_GATEWAY_IDS", "ANTHROPIC_API_KEY", "ANTHROPIC_BASE_URL", "OPENAI_API_KEY", "OPENROUTER_API_KEY"];
const CLAUDE = "claude-sonnet-5-5";
const GONE = "fireworks/glm-5.2";
const noSetpriv = !existsSync("/usr/bin/setpriv") && "no setpriv here";

/** A claude-agent run of the model `GONE` behind a gateway that answers its every request 404 in `words`: the run as read. */
async function runOnGone(t, words) {
  const gw = await startFauxGateway({ refuse: (request) => (request.body?.model === GONE ? { status: 404, message: words } : undefined) });
  t.after(() => gw.close());
  withEnv(t, { AGENT_MODEL_BASE_URL: gw.url, AGENT_MODEL: CLAUDE, AGENT_MODEL_PRICE: "1,2" }, NAMES);
  const { api } = await serve(t, { faux: undefined });
  const saved = await api("POST", "/agents", agent("claude-gone", { harness: "claude-agent", model: `agent-model/${GONE}`, max_cost_usd: 1 }));
  assert.equal(saved.status, 201, JSON.stringify(saved.body));
  const started = await api("POST", "/agents/claude-gone/runs", { input: { content: "Say hi." }, model_key: "not-a-secret-run" });
  assert.equal(started.status, 202, JSON.stringify(started.body));
  await follow(api, started.body.run_id, ["completed", "failed"], { deadlineMs: 150_000 });
  const run = (await api("GET", `/runs/${started.body.run_id}`)).body;
  assert.equal(run.status, "failed", JSON.stringify(run));
  assert.ok(gw.requests.some((r) => r.method === "POST" && r.path === "/v1/messages" && r.body?.model === GONE), "the CLI asked the gateway for the model");
  return run;
}

test("a claude-agent run whose provider answers 404 naming its model fails as a model_error with the model and the 404, in the model proxy's words unchanged", { timeout: 180_000, skip: noSetpriv }, async (t) => {
  const run = await runOnGone(t, `litellm.NotFoundError: NotFoundError: Fireworks_aiException - The model ${GONE} has been deprecated and is not found`);
  assert.equal(run.error.code, "run_failed", JSON.stringify(run.error));
  assert.deepEqual(run.error.details, { reason: "model_error", model: `agent-model/${GONE}`, status: 404 }, JSON.stringify(run.error));
  // The proxy's words, which a caller matches, as they were: the model and the status, never the provider's body.
  assert.match(run.error.message, /^claude-agent: the model provider does not serve \S+ \(HTTP 404\): name a model it serves$/, JSON.stringify(run.error));
  assert.ok(!run.error.message.includes("litellm"), JSON.stringify(run.error));
});

test("a claude-agent run whose provider answers 404 in words the model proxy passes on fails as a model_error with the model and the 404, in the CLI's words with the status", { timeout: 180_000, skip: noSetpriv }, async (t) => {
  const run = await runOnGone(t, "litellm.NotFoundError: NotFoundError: OpenAIException - 404 page not found");
  assert.equal(run.error.code, "run_failed", JSON.stringify(run.error));
  assert.deepEqual(run.error.details, { reason: "model_error", model: `agent-model/${GONE}`, status: 404 }, JSON.stringify(run.error));
  assert.match(run.error.message, /^claude-agent: API Error: 404 There's an issue with the selected model/, JSON.stringify(run.error));
});
