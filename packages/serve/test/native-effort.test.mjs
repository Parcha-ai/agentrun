import assert from "node:assert/strict";
import { test } from "node:test";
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
