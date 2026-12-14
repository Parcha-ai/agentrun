// A claude-agent run on a model its provider no longer serves ends in the model proxy's own words, naming the model and
// the status (the kernel's modelRefusedWords), when the provider's 404 says so in words that do not name the model's id
// (Fireworks' "Model not found, inaccessible, and/or not deployed") or say it was deprecated, as LiteLLM passes either on.
// Read as anything else, the 404 reaches the Claude CLI, which words it "There's an issue with the selected model", with
// neither the status nor the provider. The gateway is a loopback one (fixtures/faux-gateway.mjs); the keys are dummies.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { test } from "node:test";
import { startFauxGateway } from "./fixtures/faux-gateway.mjs";
import { agent, follow, serve, withEnv } from "./support.mjs";

const NAMES = ["AGENT_MODEL_BASE_URL", "AGENT_MODEL", "AGENT_MODEL_API_KEY", "AGENT_MODEL_PRICE", "AGENT_MODEL_FAST", "AGENT_MODEL_STRONG", "AGENT_MODEL_GATEWAY_IDS", "ANTHROPIC_API_KEY", "ANTHROPIC_BASE_URL", "OPENAI_API_KEY", "OPENROUTER_API_KEY"];
const CLAUDE = "claude-sonnet-5-5";
const GONE = "fireworks/glm-5.2";
const noSetpriv = !existsSync("/usr/bin/setpriv") && "no setpriv here";

for (const [what, words] of [
  ["its id unnamed", "litellm.NotFoundError: NotFoundError: Fireworks_aiException - Model not found, inaccessible, and/or not deployed"],
  ["deprecated", "litellm.NotFoundError: NotFoundError: OpenAIException - The model `glm-5.2` has been deprecated, learn more here: https://provider.example/deprecations"],
]) {
  test(`a claude-agent run whose provider answers its model 404 (${what}) fails in the model proxy's words, naming the model and the 404; the provider's body nowhere in its error`, { timeout: 180_000, skip: noSetpriv }, async (t) => {
    const gw = await startFauxGateway({ refuse: (request) => (request.body?.model === GONE ? { status: 404, message: words } : undefined) });
    t.after(() => gw.close());
    withEnv(t, { AGENT_MODEL_BASE_URL: gw.url, AGENT_MODEL: CLAUDE, AGENT_MODEL_PRICE: "1,2" }, NAMES);
    const { api } = await serve(t, { faux: undefined });
    assert.equal((await api("POST", "/agents", agent("claude-gone", { harness: "claude-agent", model: `agent-model/${GONE}`, max_cost_usd: 1 }))).status, 201);
    const started = await api("POST", "/agents/claude-gone/runs", { input: { content: "Say hi." }, model_key: "not-a-secret-run" });
    assert.equal(started.status, 202, JSON.stringify(started.body));
    await follow(api, started.body.run_id, ["completed", "failed"], { deadlineMs: 150_000 });
    const run = (await api("GET", `/runs/${started.body.run_id}`)).body;
    assert.equal(run.status, "failed", JSON.stringify(run));
    assert.ok(gw.requests.some((r) => r.method === "POST" && r.path === "/v1/messages" && r.body?.model === GONE), "the CLI asked the gateway for the model");
    assert.equal(run.error.code, "run_failed", JSON.stringify(run.error));
    assert.match(run.error.message, /^claude-agent: the model provider does not serve \S+ \(HTTP 404\): name a model it serves$/, JSON.stringify(run.error));
    assert.ok(!/litellm|There's an issue/.test(run.error.message), JSON.stringify(run.error));
  });
}
