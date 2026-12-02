// AGENT_MODEL_PI names pi's own default, as AGENT_MODEL_CODEX names codex's (harness.ts HARNESS_MODEL_ENV): a pi
// revision that names no model runs on it, priced by AGENT_MODEL_PI_PRICE, while claude-agent keeps AGENT_MODEL and codex
// its own. Behind a gateway claude-agent runs any id, so AGENT_MODEL cannot name a pi default without moving claude-agent
// too. No network: the gateway is a loopback fake (fixtures/faux-gateway.mjs) with a dummy key.
import assert from "node:assert/strict";
import { test } from "node:test";
import { hostModel, runModels } from "../dist/model.js";
import { startFauxGateway } from "./fixtures/faux-gateway.mjs";
import { agent, flowAgent, follow, serve, withEnv } from "./support.mjs";

const KEY = `not-a-secret-${"gateway"}`;
const NAMES = ["AGENT_MODEL_BASE_URL", "AGENT_MODEL", "AGENT_MODEL_API_KEY", "AGENT_MODEL_PRICE", "AGENT_MODEL_CODEX", "AGENT_MODEL_PI", "AGENT_MODEL_PI_PRICE", "AGENT_MODEL_FAST", "AGENT_MODEL_STRONG", "AGENT_MODEL_GATEWAY_IDS", "ANTHROPIC_API_KEY", "ANTHROPIC_BASE_URL", "OPENAI_API_KEY", "OPENROUTER_API_KEY"];
/** A hosted server's model settings, its gateway at `base`, with `extra` on top. */
const hosted = (base, extra = {}) => ({ AGENT_MODEL_BASE_URL: base, AGENT_MODEL_API_KEY: KEY, AGENT_MODEL: "claude-sonnet-5-5", AGENT_MODEL_CODEX: "gpt-6-sol", AGENT_MODEL_GATEWAY_IDS: "bare", ...extra });

test("AGENT_MODEL_PI is pi's own default: pi takes it, claude-agent is unmoved, codex keeps AGENT_MODEL_CODEX; unset, pi runs on AGENT_MODEL", () => {
  const env = hosted("http://127.0.0.1:9", { AGENT_MODEL_PI: "particle-1" });
  assert.equal(hostModel(env, "default", "pi"), "particle-1");
  assert.equal(hostModel(env, "default", "claude-agent"), hostModel(hosted("http://127.0.0.1:9"), "default", "claude-agent"), "AGENT_MODEL_PI never moves claude-agent");
  assert.equal(hostModel(env, "default", "codex"), "gpt-6-sol");
  assert.equal(hostModel(hosted("http://127.0.0.1:9"), "default", "pi"), "claude-sonnet-5-5");
});

test("AGENT_MODEL_PI never moves the host's own default: a workflow's tiers and capabilities' models, which name no harness, stay on AGENT_MODEL", async () => {
  const env = hosted("http://127.0.0.1:9", { AGENT_MODEL_PI: "particle-1" });
  for (const tier of ["default", "fast", "strong"]) assert.equal(hostModel(env, tier), "claude-sonnet-5-5", `the host's ${tier} tier`);
  // A workflow's nodes are chosen with no harness (runModelRef); a pi agent's with pi named.
  const workflow = await runModels(env, undefined, ["default", "fast"]);
  assert.deepEqual([...workflow.byTier.values()].map((model) => model.modelId), ["claude-sonnet-5-5", "claude-sonnet-5-5"]);
  assert.equal((await runModels(env, undefined, ["default"], "pi")).model.modelId, "particle-1");
});

test("behind a gateway, a pi agent naming no model is sent AGENT_MODEL_PI's id, priced at its own price, and capabilities name it pi's default; claude-agent, the host's default and a workflow stay on AGENT_MODEL", { timeout: 90_000 }, async (t) => {
  const gw = await startFauxGateway({ usage: { input: 1000, output: 100 } });
  t.after(() => gw.close());
  withEnv(t, hosted(`${gw.url}/v1`, { AGENT_MODEL_PI: "particle-1", AGENT_MODEL_PI_PRICE: "3,4" }), NAMES);
  const { api } = await serve(t, { faux: undefined });
  const capabilities = (await api("GET", "/capabilities")).body;
  const harnesses = capabilities.harnesses;
  const offer = (id) => harnesses.find((h) => h.id === id);
  assert.equal(offer("pi").default_model, "agent-model/particle-1");
  assert.equal(offer("claude-agent").default_model, "agent-model/claude-sonnet-5-5");
  assert.equal(offer("codex").default_model, "agent-model/gpt-6-sol");
  assert.equal(capabilities.models.default, "agent-model/claude-sonnet-5-5", "the host's own default is AGENT_MODEL's");

  assert.equal((await api("POST", "/agents", agent("pi-plain"))).status, 201);
  const started = await api("POST", "/agents/pi-plain/runs", { input: { content: "What is six times seven?" } });
  assert.equal(started.status, 202, JSON.stringify(started.body));
  const { rows } = await follow(api, started.body.run_id, ["completed"], { deadlineMs: 60_000 });
  const sent = gw.requests.filter((request) => request.method === "POST").map((request) => request.body?.model);
  assert.ok(sent.length > 0 && sent.every((model) => model === "particle-1"), `the gateway gets pi's own id, bare: ${sent}`);
  const usage = rows.findLast((r) => r.kind === "usage")?.usage;
  assert.deepEqual(usage, { usd: 0.0034, requests: 1 }, "1000 in at $3 and 100 out at $4 per million: AGENT_MODEL_PI_PRICE, never AGENT_MODEL's catalog price");

  // A workflow names no harness: its nodes run on AGENT_MODEL, never on pi's own default.
  const before = gw.requests.length;
  assert.equal((await api("POST", "/agents", flowAgent("flow-plain"))).status, 201);
  const flow = await api("POST", "/agents/flow-plain/runs", { input: { question: "What is six times seven?" } });
  assert.equal(flow.status, 202, JSON.stringify(flow.body));
  // Which model its node was sent is the point, not what the fake gateway's text extracts to.
  await follow(api, flow.body.run_id, ["completed", "failed"], { deadlineMs: 60_000 });
  const flowSent = gw.requests.slice(before).filter((request) => request.method === "POST").map((request) => request.body?.model);
  assert.ok(flowSent.length > 0 && flowSent.every((model) => model === "claude-sonnet-5-5"), `a workflow's nodes go to AGENT_MODEL: ${flowSent}`);
});
