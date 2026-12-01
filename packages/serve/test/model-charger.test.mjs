// Who a model request's charge is made out to (model-charger.ts): the provider of the deployment the gateway says served
// it (LiteLLM's x-litellm-model-api-base), else the model's primary provider, marked as a fallback; and the providers a
// run's allowance may name (prices.ts budgetProviders), which take the gateway's deployment providers too.
import assert from "node:assert/strict";
import { test } from "node:test";
import { modelChargedBy, primaryModelProvider, SERVED_PROVIDERS, servedProviderFrom, servedProviderOfHost } from "../dist/model-charger.js";
import { budgetProviders } from "../dist/prices.js";
import { limitsIssues } from "../dist/run-limits.js";

const API_BASE = "x-litellm-model-api-base";

test("each row of the deployment table: the api_base's host names its provider, as Headers or a plain record", () => {
  const rows = [
    ["https://acme-east.openai.azure.com", "azure"],
    ["https://acme-east.openai.azure.com/openai/deployments/gpt-5-mini", "azure"],
    ["https://acme.services.ai.azure.com/models", "azure"],
    ["https://api.openai.com", "openai"],
    ["https://api.openai.com/v1", "openai"],
    ["https://api.anthropic.com", "anthropic"],
    ["https://api.anthropic.com/v1/messages", "anthropic"],
    ["api.openai.com", "openai"],
    ["HTTPS://API.OPENAI.COM/V1", "openai"],
  ];
  for (const [base, provider] of rows) {
    assert.deepEqual(servedProviderFrom(new Headers({ [API_BASE]: base })), { provider, fallback: false }, base);
    assert.deepEqual(servedProviderFrom({ [API_BASE]: base }), { provider, fallback: false }, `${base} (record)`);
  }
  assert.deepEqual([...SERVED_PROVIDERS].sort(), ["anthropic", "azure", "openai"], "the table's providers");
});

test("an api_base the table does not name, or none, names no served provider: never a guess from a lookalike host", () => {
  for (const base of ["https://openai.azure.com.evil.example", "https://evil.example/?h=api.openai.com", "https://api.openai.com.evil.example", "https://notapi.openai.com", "https://example.com", "", "not a url at all", "https://user@api.openai.com"]) {
    assert.equal(servedProviderFrom(new Headers({ [API_BASE]: base })), undefined, JSON.stringify(base));
  }
  assert.equal(servedProviderFrom(new Headers()), undefined, "no header");
  assert.equal(servedProviderFrom({}), undefined, "no header (record)");
  assert.equal(servedProviderFrom(undefined), undefined);
  assert.equal(servedProviderOfHost("acme.openai.azure.com"), "azure", "a host as a request's record keeps it");
  assert.equal(servedProviderOfHost("api.openai.com"), "openai");
  assert.equal(servedProviderOfHost("example.com"), undefined);
  assert.equal(servedProviderOfHost(undefined), undefined);
});

test("a model's primary provider: a direct route's own, a gateway id's vendor segment, else the vendor its id is known under; none for a model no money of a provider's pays", () => {
  const cases = [
    ["openai/gpt-6.1-sol", "openai"],
    ["anthropic/claude-sonnet-5-5", "anthropic"],
    ["particle/particle-1", "particle"],
    ["openrouter/openai/gpt-6.1-sol", "openrouter"],
    ["agent-model/openai/gpt-5-mini", "openai"],
    ["agent-model/anthropic/claude-sonnet-5-5", "anthropic"],
    ["agent-model/gpt-5-mini", "openai"],
    ["agent-model/gpt-5.6-luna", "openai"],
    ["agent-model/claude-opus-5-5", "anthropic"],
    ["gpt-5-mini", "openai"],
    ["claude-sonnet-5-5", "anthropic"],
    ["o4-mini", "openai"],
    ["faux/faux-1", undefined],
    ["ollama/llama3.2", undefined],
    ["chatgpt/gpt-6.1-sol", undefined],
    ["claude-login/claude-sonnet-5-5", undefined],
    ["agent-model/mystery-7b", undefined],
    ["paid:monid:faux/person/enrich", undefined],
    ["decision:abc", undefined],
    ["", undefined],
  ];
  for (const [model, provider] of cases) assert.equal(primaryModelProvider(model), provider, model);
});

test("a model request's charge: the deployment its response names, whatever the model's name says; else the primary, marked a fallback behind a gateway", () => {
  // The same model, served by two deployments: each charge goes to the one that served it.
  assert.deepEqual(modelChargedBy("agent-model/gpt-5-mini", "acme-east.openai.azure.com"), { provider: "azure", fallback: false });
  assert.deepEqual(modelChargedBy("agent-model/gpt-5-mini", "api.openai.com"), { provider: "openai", fallback: false });
  assert.deepEqual(modelChargedBy("agent-model/gpt-5.6-luna", "acme.services.ai.azure.com"), { provider: "azure", fallback: false });
  assert.deepEqual(modelChargedBy("agent-model/claude-sonnet-5-5", "api.anthropic.com"), { provider: "anthropic", fallback: false });
  // No deployment named: the model's primary, marked so.
  assert.deepEqual(modelChargedBy("agent-model/gpt-5-mini", undefined), { provider: "openai", fallback: true });
  assert.deepEqual(modelChargedBy("gpt-5-mini", "example.com"), { provider: "openai", fallback: true }, "a host the table does not name");
  assert.deepEqual(modelChargedBy("agent-model/mystery-7b", undefined), { provider: undefined, fallback: true }, "behind a gateway, a model no vendor is known for");
  // A direct route: the server sent it to its provider itself, which is no fallback.
  assert.deepEqual(modelChargedBy("openai/gpt-6.1-sol", undefined), { provider: "openai", fallback: false });
  assert.deepEqual(modelChargedBy("anthropic/claude-sonnet-5-5", undefined), { provider: "anthropic", fallback: false });
  // A model billed to a plan, local or faux: no provider's money pays it.
  for (const model of ["faux/faux-1", "ollama/llama3.2", "chatgpt/gpt-6.1-sol", "claude-login/claude-sonnet-5-5"]) assert.deepEqual(modelChargedBy(model, undefined), { provider: undefined, fallback: false }, model);
});

test('"azure" is a provider an allowance may name, beside the model keys\' and every computer\'s', () => {
  const known = budgetProviders({});
  for (const name of ["azure", "openai", "anthropic", "daytona", "render"]) assert.ok(known.has(name), name);
  const issues = limitsIssues({ limits: { time_usd: 0, other_usd: 1, allowances: [{ provider: "azure", usd: 2 }, { provider: "openai", usd: 1 }] } }, () => known);
  assert.deepEqual(issues, [], "an azure allowance is taken");
  const wrong = limitsIssues({ limits: { time_usd: 0, other_usd: 1, allowances: [{ provider: "Azure", usd: 2 }] } }, () => known);
  assert.equal(wrong.length, 1);
  assert.match(wrong[0].fix, /"azure"/, "named letter for letter");
});
