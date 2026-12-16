// claude-agent behind serve's gateway with no model key of its own (a hosted server: AGENT_MODEL_BASE_URL, no
// ANTHROPIC_API_KEY, no OPENROUTER_API_KEY, each run bringing its own gateway key): it defaults to the gateway's model
// when that model is a Claude model the gateway takes on Anthropic's Messages API (model.ts gatewayWire), and a run's
// turns go to <gateway>/v1/messages with the run's own key as a bearer token, booked at the catalog's price, the same
// key pi and codex spend there. Outside the gateway, or behind one whose model is not Claude's, it has no default, as
// before. Every request goes to a loopback gateway (fixtures/faux-gateway.mjs) with dummy keys.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { test } from "node:test";
import { startFauxGateway } from "./fixtures/faux-gateway.mjs";
import { agent, follow, serve, withEnv } from "./support.mjs";
import { runOffer } from "./harness-offer-support.mjs";

const KEY = (name) => `not-a-secret-${name}`;
const NAMES = ["AGENT_MODEL_BASE_URL", "AGENT_MODEL", "AGENT_MODEL_API_KEY", "AGENT_MODEL_PRICE", "AGENT_MODEL_FAST", "AGENT_MODEL_STRONG", "AGENT_MODEL_GATEWAY_IDS", "ANTHROPIC_API_KEY", "ANTHROPIC_BASE_URL", "OPENAI_API_KEY", "OPENROUTER_API_KEY"];
/** The gateway's Claude model, as the hosted server names it (AGENT_MODEL): an id with no provider. */
const CLAUDE = "claude-sonnet-5-5";
const USAGE = { input: 1000, output: 100 };
/** claude-sonnet-5-5 in serve's catalog: $2 in, $10 out per million tokens. */
const EACH = (USAGE.input * 2 + USAGE.output * 10) / 1e6;
const noSetpriv = !existsSync("/usr/bin/setpriv") && "no setpriv here";

async function gateway(t) {
  const gw = await startFauxGateway({ usage: USAGE });
  t.after(() => gw.close());
  return gw;
}

/** claude-agent's offer in capabilities, without the fields that follow the host (memory, models, words). */
async function claudeOffer(api) {
  const { run_memory_mib, steer, ...offer } = runOffer((await api("GET", "/capabilities")).body.harnesses.find((h) => h.id === "claude-agent"));
  return offer;
}

test("behind serve's gateway with no Anthropic or OpenRouter key, claude-agent defaults to the gateway's Claude model, and a run sends POST /v1/messages to the gateway with the run's own key as a bearer token, booked at the catalog's price under the agent's spend cap", { timeout: 180_000, skip: noSetpriv }, async (t) => {
  const gw = await gateway(t);
  withEnv(t, { AGENT_MODEL_BASE_URL: gw.url, AGENT_MODEL: CLAUDE }, NAMES);
  const { api } = await serve(t, { faux: undefined });
  assert.deepEqual(await claudeOffer(api), { id: "claude-agent", available: true, default_model: `agent-model/${CLAUDE}` });
  const pi = (await api("GET", "/capabilities")).body.harnesses.find((h) => h.id === "pi");
  assert.equal(pi.default_model, `agent-model/${CLAUDE}`);
  assert.ok(!pi.models.includes(CLAUDE), "a bare gateway id is not a provider/model picker entry");
  assert.ok(pi.effort_levels.includes("high"), "the resolved default still has a native reasoning level");
  assert.deepEqual(pi.model_effort_levels[pi.default_model], pi.effort_levels);
  // Capped: a cap is kept only on a priced model, so a run on an unpriced one would be refused before it starts.
  const saved = await api("POST", "/agents", agent("claude-gw", { harness: "claude-agent", max_cost_usd: 1 }));
  assert.equal(saved.status, 201, JSON.stringify(saved.body));
  assert.deepEqual((saved.body.warnings ?? []).filter((w) => w.field === "definition.model"), [], "it runs on the gateway's model");
  // The server holds no gateway key: a run brings its own (run-model-key.ts), as pi's and codex's do.
  const refused = await api("POST", "/agents/claude-gw/runs", { input: { content: "Say hi." } });
  assert.deepEqual([refused.status, refused.body.error?.code], [422, "model_key_required"], JSON.stringify(refused.body));
  assert.deepEqual(gw.requests, [], "nothing was sent for it");
  const RUN_KEY = KEY("run");
  const started = await api("POST", "/agents/claude-gw/runs", { input: { content: "Say hi." }, model_key: RUN_KEY });
  assert.equal(started.status, 202, JSON.stringify(started.body));
  const { rows } = await follow(api, started.body.run_id, ["completed", "failed"], { deadlineMs: 150_000 });
  const run = (await api("GET", `/runs/${started.body.run_id}`)).body;
  assert.equal(run.status, "completed", JSON.stringify(run.error));
  const posts = gw.requests.filter((r) => r.method === "POST");
  assert.ok(posts.length >= 1, "the CLI asked the gateway");
  const shapes = [...new Set(posts.map((r) => JSON.stringify([r.path, r.headers.authorization ?? null, r.headers["x-api-key"] ?? null, r.body?.model])))].map((s) => JSON.parse(s));
  assert.deepEqual(shapes, [["/v1/messages", `Bearer ${RUN_KEY}`, null, CLAUDE]], JSON.stringify(gw.requests));
  const usage = rows.findLast((r) => r.kind === "usage")?.usage;
  assert.deepEqual(usage, { usd: Math.round(posts.length * EACH * 1e6) / 1e6, requests: posts.length }, "each answer once, at the catalog's price");
});

test("the gateway's Claude default resolves to one priced model on the launch's path (runModelRef) and the run's (wireModels)", { timeout: 60_000 }, async (t) => {
  const gw = await gateway(t);
  withEnv(t, { AGENT_MODEL_BASE_URL: gw.url, AGENT_MODEL: CLAUDE }, NAMES);
  const { runModelRef, wireModels } = await import("../dist/model.js");
  const { harnessOf } = await import("../dist/harness-table.js");
  const env = { ...process.env };
  const { models, model, unpriced } = await wireModels(harnessOf(env, "claude-agent"), env, undefined);
  assert.deepEqual(model, { provider: "agent-model", modelId: CLAUDE });
  assert.deepEqual([...unpriced], []);
  const listed = models.getModel(model.provider, model.modelId);
  assert.deepEqual([listed?.cost.input, listed?.cost.output], [2, 10], "priced from the catalog");
  assert.deepEqual(await runModelRef(env, { kind: "agentic", body: { harness: "claude-agent" } }), model);
});

for (const [why, settings] of [
  ["outside the gateway", {}],
  ["behind a gateway whose model is not Claude's", { AGENT_MODEL: "openai/gpt-6.1-sol" }],
  ["behind a gateway that names no model", { AGENT_MODEL: undefined }],
]) {
  test(`with no Anthropic or OpenRouter key, ${why}, claude-agent has no default model, as before`, { timeout: 60_000 }, async (t) => {
    const gw = await gateway(t);
    const env = why === "outside the gateway" ? { AGENT_MODEL: CLAUDE } : { AGENT_MODEL_BASE_URL: gw.url, AGENT_MODEL: CLAUDE, ...settings };
    withEnv(t, Object.fromEntries(Object.entries(env).filter(([, value]) => value !== undefined)), NAMES);
    const { api } = await serve(t, { faux: undefined });
    const offer = await claudeOffer(api);
    assert.equal(offer.default_model, null, JSON.stringify(offer));
    assert.deepEqual(gw.requests, []);
  });
}

test("behind the gateway with an Anthropic key held, claude-agent keeps its key's default, never the gateway's", { timeout: 60_000 }, async (t) => {
  const gw = await gateway(t);
  withEnv(t, { AGENT_MODEL_BASE_URL: gw.url, AGENT_MODEL: CLAUDE, AGENT_MODEL_API_KEY: KEY("gateway"), ANTHROPIC_API_KEY: KEY("anthropic") }, NAMES);
  const { api } = await serve(t, { faux: undefined });
  assert.equal((await claudeOffer(api)).default_model, "anthropic/claude-sonnet-5-5");
});

test("the gateway's Claude default needs a gateway serve sends to: none without AGENT_MODEL_BASE_URL, or with one that is not a model gateway", { timeout: 30_000 }, async () => {
  const { gatewayClaudeModel } = await import("../dist/model.js");
  assert.equal(await gatewayClaudeModel({ AGENT_MODEL: CLAUDE }), undefined);
  assert.equal(await gatewayClaudeModel({ AGENT_MODEL: CLAUDE, AGENT_MODEL_BASE_URL: "https://api.particle.ai/v1" }), undefined);
  assert.deepEqual(await gatewayClaudeModel({ AGENT_MODEL: CLAUDE, AGENT_MODEL_BASE_URL: "https://gateway.example/v1" }), { provider: "agent-model", modelId: CLAUDE });
});

test("a refused key on the gateway's Claude default names the gateway's key, never Anthropic's", { timeout: 30_000 }, async () => {
  const { runKeyOf } = await import("../dist/key-refusal.js");
  const env = { AGENT_MODEL_BASE_URL: "https://gateway.example/v1", AGENT_MODEL: CLAUDE };
  const gateway = { who: "The gateway at AGENT_MODEL_BASE_URL", field: "AGENT_MODEL_API_KEY", saved: false };
  assert.deepEqual(runKeyOf(env, "claude-agent"), gateway, "the default: no model named");
  assert.deepEqual(runKeyOf(env, "claude-agent", `agent-model/${CLAUDE}`), gateway, "the default, named");
  // With an Anthropic key held, claude-agent's model is Anthropic's own, on that key, as before.
  assert.equal(runKeyOf({ ...env, ANTHROPIC_API_KEY: KEY("anthropic") }, "claude-agent")?.field, "ANTHROPIC_API_KEY");
});
