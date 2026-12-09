// Codex's own search (web_search picked `native` on codex) runs only on a model the pinned Codex offers it on: not on one
// its catalog runs in code mode (gpt-6.1-sol, gpt-6-luna), where Codex offers the model no web search. There the plane
// says so in words (`unavailable: no native search for codex on <model>`) instead of resolving native, so the run is not
// left with no search at all, and the host's web_search is not taken away from it (ownSearchRuns). Codex 0.174 runs
// gpt-6.1-terra and gpt-6.2-* in code mode too. On every other model codex offers (gpt-5.5) it stays native. The run's model reaches Codex with at most one
// namespace (provider.ts): OpenRouter's slug, `openai/<id>`, which Codex finds as it finds `<id>`.
import assert from "node:assert/strict";
import { test } from "node:test";
import { explainCapability, planeFor } from "../dist/tool-plane.js";
import { ownSearchRuns } from "../dist/adapters.js";
import { providerFor } from "../dist/provider.js";
import { facts } from "@parcha/agentrun-harness-codex/facts";

const env = { AGENT_MODEL: "anthropic/claude-sonnet-5-5", OPENAI_API_KEY: "not-a-secret" };
const native = { web_search: { provider: "native" } };

test("codex's own search, picked: native on a model Codex offers it on, refused in words on one it runs in code mode", () => {
  for (const model of ["openai/gpt-5.5"]) {
    const plane = planeFor(env, { harness: "codex", tools: ["web_search"], model }, native);
    assert.equal(plane.web_search, "native", model);
    assert.equal(ownSearchRuns(facts, plane), true, `${model}: the host's web_search is not handed beside Codex's`);
  }
  for (const model of ["openai/gpt-6.1-sol", "openai/gpt-6-luna", "openai/gpt-6.1-terra", "openai/gpt-6.2-sol", "openai/gpt-6.2-astra"]) {
    const plane = planeFor(env, { harness: "codex", tools: ["web_search"], model }, native);
    assert.equal(plane.web_search, `unavailable: no native search for codex on ${model}`, model);
    assert.equal(ownSearchRuns(facts, plane), false, `${model}: no search of Codex's own is counted on`);
  }
  const why = explainCapability("web_search", { gateway: false, parallelKey: false, harness: "codex", pick: "native", model: "openai/gpt-6.1-sol", facts });
  assert.equal(why.why, "no native search for codex on openai/gpt-6.1-sol: Codex runs this model in its code mode, which offers no web search of its own");
});

test("on auto, codex on a code-mode model searches as on any other: the server's provider, never Codex's own", () => {
  assert.equal(planeFor(env, { harness: "codex", tools: ["web_search"], model: "openai/gpt-6.1-sol" }, {}).web_search, "firecrawl-keyless");
});

test("the model Codex is handed has at most one namespace: OpenRouter's slug as it is, OpenAI's id bare", () => {
  const openRouter = { OPENROUTER_API_KEY: "not-a-secret" };
  assert.equal(providerFor("openai-responses", openRouter, { provider: "openrouter", modelId: "openai/gpt-6.1-terra" }, "codex").modelId, "openai/gpt-6.1-terra");
  assert.equal(providerFor("openai-responses", openRouter, { provider: "openai", modelId: "gpt-6.1-terra" }, "codex").modelId, "openai/gpt-6.1-terra", "an OpenAI model through OpenRouter alone");
  assert.equal(providerFor("openai-responses", { OPENAI_API_KEY: "not-a-secret" }, { provider: "openai", modelId: "gpt-6.1-terra" }, "codex").modelId, "gpt-6.1-terra");
});
