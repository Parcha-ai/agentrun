import assert from "node:assert/strict";
import { test } from "node:test";
import { agent, serve, withEnv } from "./support.mjs";
import { readLaunchBody } from "../dist/run-launch.js";
import { nativeEffortLevels } from "../dist/native-effort.js";
import { thinkingFor } from "../dist/adapters.js";
import { facts as codex } from "@parcha/agentrun-harness-codex/facts";
import { agyFacts } from "@parcha/agentrun-harness-acp";

test("exposes native harness choices and never promotes unsupported effort", () => {
  assert.deepEqual(nativeEffortLevels({}, "codex"), ["low", "medium", "high", "xhigh"]);
  assert.equal(thinkingFor(codex, "xhigh"), "xhigh");
  assert.equal(thinkingFor(codex, "max"), undefined);
  assert.deepEqual(agyFacts.thinking, ["high"]);
  assert.equal(thinkingFor(agyFacts, "low"), undefined);
});

test("Pi offers only distinct reasoning settings for the exact provider route", () => {
  assert.deepEqual(nativeEffortLevels({}, "pi", "particle/particle-1"), ["low", "high", "max"]);
  assert.deepEqual(nativeEffortLevels({}, "pi", "openrouter/particle-ai/particle-1"), ["low", "medium", "high", "xhigh", "max"]);
  assert.deepEqual(nativeEffortLevels({}, "pi", "openai/gpt-4o"), []);
  assert.deepEqual(nativeEffortLevels({}, "pi", "agent-model/openai/gpt-6.1-sol"), ["low", "medium", "high", "xhigh", "max"]);
  assert.deepEqual(nativeEffortLevels({}, "codex", "agent-model/openai/gpt-6.1-sol"), ["low", "medium", "high", "xhigh"]);
  assert.equal(nativeEffortLevels({}, "pi", "agent-model/unlisted"), undefined);
});

test("translated models never offer a level their provider would ignore or clamp", () => {
  for (const harness of ["pi", "codex", "claude-agent", "opencode"]) {
    assert.deepEqual(nativeEffortLevels({}, harness, "ollama/local:latest"), [], harness);
  }
  assert.deepEqual(nativeEffortLevels({}, "codex", "openrouter/deepseek/deepseek-v3.2"), ["low", "medium", "high"]);
  assert.deepEqual(nativeEffortLevels({}, "codex", "agent-model/openrouter/deepseek/deepseek-v3.2"), ["low", "medium", "high"]);
  assert.deepEqual(nativeEffortLevels({}, "codex", "agent-model/team/openrouter/deepseek/deepseek-v3.2"), ["low", "medium", "high"]);
  assert.equal(nativeEffortLevels({}, "pi", "team/openai/gpt-6.1-sol"), undefined, "only a gateway can carry an alias");
  assert.equal(nativeEffortLevels({}, "pi", "agent-model/team/unknown/gpt-6.1-sol"), undefined, "a familiar name alone is insufficient");
  assert.deepEqual(nativeEffortLevels({}, "codex", "agent-model/ollama/local:latest"), ["low", "medium", "high", "xhigh"]);
});

// No runner: inspect the persisted launch that a worker will claim, without sending any model requests.
const options = { runner: false, harnesses: false, faux: undefined };
function gateway(t) {
  withEnv(t, { AGENT_MODEL_BASE_URL: "http://127.0.0.1:9/v1", AGENT_MODEL_API_KEY: "not-a-secret", AGENT_MODEL: "openai/gpt-6.1-sol" },
    ["AGENT_MODEL_GATEWAY_IDS", "AGENT_THINKING", "OPENAI_API_KEY", "PARTICLE_API_KEY"]);
}
const effortOf = async (server, id) => readLaunchBody((await server.store.runs.launch(id)).body).effort;

test("older v2 run requests can use the original three levels even on a model without native reasoning", async (t) => {
  gateway(t);
  const server = await serve(t, options);
  const { api } = server;
  const plain = agent("plain", { model: "openai/gpt-4o" });
  assert.equal((await api("POST", "/agents", plain)).status, 201);
  const input = { content: "Hello." };
  for (const effort of ["low", "medium", "high"]) {
    const run = await api("POST", "/agents/plain/runs", { input, effort });
    assert.equal(run.status, 202, JSON.stringify(run.body));
    assert.equal(await effortOf(server, run.body.run_id), effort);
  }
  for (const effort of ["xhigh", "max", "unknown"]) {
    const run = await api("POST", "/agents/plain/runs", { input, effort });
    assert.equal(run.status, 422);
    assert.equal(run.body.error.fields[0].field, "effort");
  }
  const external = { source: "example", kind: "agent", id: "one", version: "1" };
  const definition = { name: "Reader", instructions: "Answer.", model: "particle/particle-1", thinking: "max", skills: [], tools: [] };
  for (const [effort, expected] of [["medium", "medium"], ["low", "low"], ["max", "max"], [undefined, "max"]]) {
    const run = await api("POST", "/runs", { external, definition, input, effort });
    assert.equal(run.status, 202, JSON.stringify(run.body));
    assert.equal(await effortOf(server, run.body.run_id), expected, "an unsupported override must not become the saved max");
  }
});
