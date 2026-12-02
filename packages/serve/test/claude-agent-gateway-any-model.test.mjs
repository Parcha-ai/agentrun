// claude-agent behind serve's gateway runs any model the run names as the gateway's (`agent-model/<id>`), not only a
// Claude one: a GPT model, or a namespaced one such as fireworks/kimi-k3, goes to <gateway>/v1/messages as the gateway's
// own string, and the gateway translates it. Its default stays the gateway's Claude model (claude-agent-gateway-default),
// and outside a gateway it still runs Anthropic's models only. Every request goes to a loopback gateway
// (fixtures/faux-gateway.mjs) with dummy keys.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { test } from "node:test";
import { startFauxGateway } from "./fixtures/faux-gateway.mjs";
import { agent, follow, serve, withEnv } from "./support.mjs";

const NAMES = ["AGENT_MODEL_BASE_URL", "AGENT_MODEL", "AGENT_MODEL_API_KEY", "AGENT_MODEL_PRICE", "AGENT_MODEL_FAST", "AGENT_MODEL_STRONG", "AGENT_MODEL_GATEWAY_IDS", "ANTHROPIC_API_KEY", "ANTHROPIC_BASE_URL", "OPENAI_API_KEY", "OPENROUTER_API_KEY"];
const CLAUDE = "claude-sonnet-5-5";
const SAID = "said-through-the-gateway";
const noSetpriv = !existsSync("/usr/bin/setpriv") && "no setpriv here";

test("claude-agent runs a gateway model only behind the gateway, as the gateway's own string; its default and its no-gateway rule are unchanged", async () => {
  const { harnessRuns, hostModel } = await import("../dist/model.js");
  const { modelOn, providerFor } = await import("../dist/provider.js");
  const gw = { AGENT_MODEL_BASE_URL: "http://127.0.0.1:9" };
  for (const id of ["agent-model/gpt-6.1-terra", "agent-model/gemini-3.8-flash", "agent-model/fireworks/kimi-k3", `agent-model/${CLAUDE}`]) {
    assert.equal(harnessRuns(gw, id, "claude-agent"), true, `behind a gateway: ${id}`);
    assert.equal(harnessRuns({ ANTHROPIC_API_KEY: "not-a-secret" }, id, "claude-agent"), false, `no gateway: ${id}`);
  }
  // Another vendor's own id is not the gateway's: Messages sends only the gateway's ids there (provider.ts providerFor).
  assert.equal(harnessRuns(gw, "openai/gpt-6.1-sol", "claude-agent"), false);
  assert.equal(hostModel({ ...gw, AGENT_MODEL: "gpt-6.1-terra" }, "default", "claude-agent"), undefined, "its default is never a non-Claude gateway model");
  assert.deepEqual(await modelOn("anthropic-messages", gw, "agent-model/fireworks/kimi-k3", "claude-agent"), { model: { provider: "agent-model", modelId: "fireworks/kimi-k3" } }, "a namespaced gateway id is kept whole");
  const sent = providerFor("anthropic-messages", gw, { provider: "agent-model", modelId: "gpt-6.1-terra" }, "claude-agent");
  assert.deepEqual([sent.origin, sent.modelId, sent.auth], ["http://127.0.0.1:9", "gpt-6.1-terra", "bearer"]);
});

for (const model of ["gpt-6.1-terra", "fireworks/kimi-k3"]) {
  test(`behind serve's gateway, claude-agent saves and runs agent-model/${model}: its turns, a shell call and its answer go to POST /v1/messages naming ${model}`, { timeout: 180_000, skip: noSetpriv }, async (t) => {
    const gw = await startFauxGateway({ usage: { input: 1000, output: 100 }, text: `done: ${SAID}`, call: (request) => (JSON.stringify(request.body ?? {}).includes(SAID) ? undefined : { name: "Bash", input: { command: `echo ${SAID}`, description: "Say it" } }) });
    t.after(() => gw.close());
    withEnv(t, { AGENT_MODEL_BASE_URL: gw.url, AGENT_MODEL: CLAUDE, AGENT_MODEL_PRICE: "1,2" }, NAMES);
    const { api } = await serve(t, { faux: undefined });
    const saved = await api("POST", "/agents", agent("claude-any", { harness: "claude-agent", model: `agent-model/${model}`, max_cost_usd: 1 }));
    assert.equal(saved.status, 201, JSON.stringify(saved.body));
    assert.deepEqual((saved.body.warnings ?? []).filter((w) => w.field === "definition.model"), [], "no refusal of the pair");
    const started = await api("POST", "/agents/claude-any/runs", { input: { content: "Run the command, then say done." }, model_key: "not-a-secret-run" });
    assert.equal(started.status, 202, JSON.stringify(started.body));
    const { rows } = await follow(api, started.body.run_id, ["completed", "failed"], { deadlineMs: 150_000 });
    const run = (await api("GET", `/runs/${started.body.run_id}`)).body;
    assert.equal(run.status, "completed", JSON.stringify(run.error));
    const posts = gw.requests.filter((r) => r.method === "POST");
    assert.ok(posts.length >= 2, "a tool call and the turn after it");
    assert.deepEqual([...new Set(posts.map((r) => JSON.stringify([r.path, r.body?.model])))].map((s) => JSON.parse(s)), [["/v1/messages", model]], JSON.stringify(gw.requests));
    assert.ok(posts.some((r) => JSON.stringify(r.body).includes(SAID) && JSON.stringify(r.body).includes("tool_result")), "the shell call's output went back to the model");
    const usage = rows.findLast((r) => r.kind === "usage")?.usage;
    assert.ok(usage?.usd > 0, `priced: ${JSON.stringify(usage)}`);
  });
}
