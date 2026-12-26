// The window a Claude Code session is told on the host's gateway: the model's own from the vendor's list, so the CLI
// summarises where it does by itself on a model of a million tokens, 400,000, and never past the input a model's price
// first rises at. Other harnesses, and other vendors' models on this one, keep the gateway's. A loopback gateway, dummy keys.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { describe, test } from "node:test";
import { startFauxGateway } from "./fixtures/faux-gateway.mjs";
import { agent, follow, serve, withEnv } from "./support.mjs";

const { ADAPTER_FACTS } = await import("../dist/adapter-facts.js");
const { catalogPrices, vendorWindow } = await import("../dist/model.js");

const NAMES = ["AGENT_MODEL_BASE_URL", "AGENT_MODEL", "AGENT_MODEL_API_KEY", "AGENT_MODEL_PRICE", "AGENT_MODEL_FAST", "AGENT_MODEL_STRONG", "AGENT_MODEL_GATEWAY_IDS", "ANTHROPIC_API_KEY", "ANTHROPIC_BASE_URL", "OPENAI_API_KEY", "OPENROUTER_API_KEY"];
const noSetpriv = !existsSync("/usr/bin/setpriv") && "no setpriv here";
const asksSummary = (request) => /Respond with TEXT ONLY/.test(JSON.stringify((request.body?.messages ?? []).slice(-3)));

test("vendorWindow: the vendor's own window, under the input its price first rises at; no other vendor's route, no unlisted model", async () => {
  const catalog = await catalogPrices();
  const of = (id) => vendorWindow(catalog, id, "anthropic");
  for (const id of ["claude-opus-5-6", "claude-sonnet-5.6", "anthropic/claude-fable-5-2", "claude-opus-4-6"]) assert.equal(of(id), 1_000_000, id);
  assert.equal(of("claude-haiku-4-5"), 200_000);
  assert.equal(of("claude-haiku-5-5"), 100_000, "its price rises past 100,000");
  for (const id of ["bedrock/claude-opus-5-6", "openrouter/anthropic-like/claude-opus-5-6", "gpt-6.1-sol", "fireworks/kimi-k3", "our-claude"]) assert.equal(of(id), undefined, id);
});

test("Claude Code alone takes the vendor's window on the gateway", () => {
  assert.deepEqual(Object.values(ADAPTER_FACTS).filter((facts) => facts.vendorWindow).map((facts) => facts.id), ["claude-agent"]);
});

/** A run on gateway model `id` whose model reads a long file at each answer until the CLI summarises, then ends: the size,
 *  in tokens as the gateway counts them, of the last request before the summary. */
async function summarisedAt(t, id) {
  const options = { usage: { input: 0, output: 20 }, text: "done" };
  const sizes = [];
  let summarised;
  options.call = (request) => {
    const size = Math.ceil(JSON.stringify(request.body).length / 4);
    options.usage = { input: size, output: 20 };
    if (asksSummary(request)) return void (summarised ??= sizes.at(-1));
    if (!(request.body?.tools ?? []).some((tool) => tool.name === "mcp__hands__read") || summarised !== undefined || sizes.length > 60) return undefined;
    sizes.push(size);
    return sizes.length === 1 ? { name: "mcp__hands__write", input: { path: "long.md", content: "word ".repeat(9_600) }, id: "toolu_1" } : { name: "mcp__hands__read", input: { path: "long.md" }, id: `toolu_${sizes.length}` };
  };
  const gw = await startFauxGateway(options);
  t.after(() => gw.close());
  withEnv(t, { AGENT_MODEL_BASE_URL: gw.url, AGENT_MODEL: "claude-sonnet-5-6", AGENT_MODEL_PRICE: "1,2" }, NAMES);
  const { api } = await serve(t, { faux: undefined });
  const saved = await api("POST", "/agents", agent("claude-window", { harness: "claude-agent", model: `agent-model/${id}`, tools: ["read", "write"] }));
  assert.equal(saved.status, 201, JSON.stringify(saved.body));
  const started = await api("POST", "/agents/claude-window/runs", { input: { content: "Read the file." }, model_key: "not-a-secret-run" });
  assert.equal(started.status, 202, JSON.stringify(started.body));
  await follow(api, started.body.run_id, ["completed", "failed"], { deadlineMs: 80_000 });
  const run = (await api("GET", `/runs/${started.body.run_id}`)).body;
  assert.equal(run.status, "completed", JSON.stringify(run.error));
  t.diagnostic(`${id}: summarised after ${summarised} tokens, request ${sizes.length}`);
  return summarised;
}

// The CLI summarises about 33,000 tokens under its window.
for (const [id, window] of [["claude-opus-5-6", 400_000], ["claude-haiku-5-5", 100_000], ["fireworks/kimi-k3", 128_000]]) {
  test(`a run on agent-model/${id} is summarised as a window of ${window} fills`, { skip: noSetpriv, timeout: 90_000 }, async (t) => {
    const at = await summarisedAt(t, id);
    assert.ok(at > window - 60_000 && at < window - 25_000, `summarised after ${at} tokens`);
  });
}
