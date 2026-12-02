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
// The tool_result blocks a Messages request carries, as text, each with whether it is an error.
const toolResults = (request) => (request.body?.messages ?? []).flatMap((m) => (Array.isArray(m.content) ? m.content : [])).filter((b) => b?.type === "tool_result");
const resultText = (block) => (typeof block.content === "string" ? block.content : (block.content ?? []).map((part) => part?.text ?? "").join(""));
// The model writes a file with its hands, then reads it back, then answers: one call per turn, by the results so far. A
// request that offers no hands (the CLI's own side requests) is answered with text.
const STEPS = [{ id: "toolu_write", name: "mcp__hands__write", input: { path: "said.md", content: `${SAID}\n` } }, { id: "toolu_read", name: "mcp__hands__read", input: { path: "said.md" } }];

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
  test(`behind serve's gateway, claude-agent saves and runs agent-model/${model}: its turns, a write and a read of a file and its answer go to POST /v1/messages naming ${model}`, { timeout: 180_000, skip: noSetpriv }, async (t) => {
    const gw = await startFauxGateway({ usage: { input: 1000, output: 100 }, text: `done: ${SAID}`, call: (request) => ((request.body?.tools ?? []).some((tool) => tool.name === STEPS[0].name) ? STEPS[toolResults(request).length] : undefined) });
    t.after(() => gw.close());
    withEnv(t, { AGENT_MODEL_BASE_URL: gw.url, AGENT_MODEL: CLAUDE, AGENT_MODEL_PRICE: "1,2" }, NAMES);
    const { api } = await serve(t, { faux: undefined });
    const saved = await api("POST", "/agents", agent("claude-any", { harness: "claude-agent", model: `agent-model/${model}`, max_cost_usd: 1, tools: ["read", "write"] }));
    assert.equal(saved.status, 201, JSON.stringify(saved.body));
    assert.deepEqual((saved.body.warnings ?? []).filter((w) => w.field === "definition.model"), [], "no refusal of the pair");
    const started = await api("POST", "/agents/claude-any/runs", { input: { content: "Write said.md, read it back, then say done." }, model_key: "not-a-secret-run" });
    assert.equal(started.status, 202, JSON.stringify(started.body));
    const { rows } = await follow(api, started.body.run_id, ["completed", "failed"], { deadlineMs: 150_000 });
    const run = (await api("GET", `/runs/${started.body.run_id}`)).body;
    assert.equal(run.status, "completed", JSON.stringify(run.error));
    const posts = gw.requests.filter((r) => r.method === "POST");
    assert.ok(posts.length >= 3, "two tool calls and the turn after them");
    assert.deepEqual([...new Set(posts.map((r) => JSON.stringify([r.path, r.body?.model])))].map((s) => JSON.parse(s)), [["/v1/messages", model]], JSON.stringify(gw.requests));
    // Both calls succeeded, and the model was told so: the read's result, sent back on the next turn, is the file's line.
    const calls = rows.filter((r) => r.kind === "tool_result").map((r) => [r.tool_name, r.tool_status]);
    assert.deepEqual(calls, [["write", "success"], ["read", "success"]], JSON.stringify(rows.filter((r) => r.kind === "tool_result")));
    const told = toolResults(posts.at(-1));
    assert.equal(told.length, 2, JSON.stringify(told));
    assert.ok(told.every((block) => block.is_error !== true), JSON.stringify(told));
    assert.ok(resultText(told[1]).includes(SAID), `the read's result went back to the model: ${JSON.stringify(told)}`);
    const usage = rows.findLast((r) => r.kind === "usage")?.usage;
    assert.ok(usage?.usd > 0, `priced: ${JSON.stringify(usage)}`);
  });
}
