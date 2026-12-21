// AGENT_MODEL_GATEWAY_KIND=litellm says serve's gateway is LiteLLM, which keeps no record of a stream its client stopped:
// serve hands that to each harness's model proxy (Provider.gateway, ModelProxyOptions.gateway), so a stop before the first
// token, which has no LiteLLM call id to read, is booked at what was seen. It is the configuration alone that says so:
// the spend-logs metadata header goes to any gateway serve has, LiteLLM or not. Never to a vendor's own endpoint. No
// network: the gateway is a loopback address nothing listens on, and the module's adapter opens nothing.
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { scratch } from "./support.mjs";

const { providerFor } = await import("../dist/provider.js");
const { MODEL_PROVIDER } = await import("../dist/model.js");
const { RUN_ENV_NAMES } = await import("../dist/runner/run-env.js");
const { HARNESS_MODULES_ENV, harnessOf } = await import("../dist/harness-table.js");

const KEY = `not-a-secret-${"gateway"}`;
const GW = "http://127.0.0.1:9";
const LITELLM = { AGENT_MODEL_GATEWAY_KIND: "litellm" };
const gemini = { provider: MODEL_PROVIDER, modelId: "gemini-4-neon" };

test("serve's gateway is LiteLLM to its providers on every wire only where AGENT_MODEL_GATEWAY_KIND says so", () => {
  const base = { AGENT_MODEL_BASE_URL: `${GW}/v1`, AGENT_MODEL_API_KEY: KEY };
  assert.equal(providerFor("gemini-generate", { ...base, ...LITELLM }, gemini, "agy").gateway, "litellm");
  assert.equal(providerFor("openai-responses", { ...base, ...LITELLM }, { provider: MODEL_PROVIDER, modelId: "gpt-6.1-sol" }, "codex").gateway, "litellm");
  assert.equal(providerFor("anthropic-messages", { ...base, ...LITELLM }, { provider: MODEL_PROVIDER, modelId: "claude-sonnet-5-5" }, "claude-agent").gateway, "litellm");
  // claude-agent's endpoint on the gateway's origin is the gateway's too.
  assert.equal(providerFor("anthropic-messages", { ...base, ...LITELLM, ANTHROPIC_BASE_URL: GW, ANTHROPIC_API_KEY: KEY }, { provider: "anthropic", modelId: "claude-sonnet-5-5" }, "claude-agent").gateway, "litellm");
  assert.equal(providerFor("gemini-generate", base, gemini, "agy").gateway, undefined, "unset");
  assert.equal(providerFor("gemini-generate", { ...base, AGENT_MODEL_GATEWAY_KIND: "other" }, gemini, "agy").gateway, undefined, "any other value");
  // A vendor's own endpoint is never the gateway, whatever the setting.
  assert.equal(providerFor("anthropic-messages", { ...LITELLM, ANTHROPIC_API_KEY: KEY }, { provider: "anthropic", modelId: "claude-sonnet-5-5" }, "claude-agent").gateway, undefined);
  assert.equal(providerFor("anthropic-messages", { ...base, ...LITELLM, ANTHROPIC_BASE_URL: "https://anthropic.example", ANTHROPIC_API_KEY: KEY }, { provider: "anthropic", modelId: "claude-sonnet-5-5" }, "claude-agent").gateway, undefined, "off the gateway's origin");
});

test("a runner carries the setting to its runs, as it carries the gateway's other settings", () => {
  assert.ok(RUN_ENV_NAMES.has("AGENT_MODEL_GATEWAY_KIND"));
});

test("a harness module's launch (agy's and Goose's path) is told the gateway is LiteLLM", async (t) => {
  const dir = await scratch(t);
  const path = join(dir, "acme-gateway-module.mjs");
  // Its adapter says what its launch's provider was told, and opens nothing.
  writeFileSync(path, `export const entries = (_builtins, kit) => ({ acme: kit.adapterEntry({
  id: "acme", label: "Acme", wire: "gemini-generate", steer: false, rerunsStarted: false, recoversCutAnswers: 0,
  runMib: 64, thinking: ["high"], ownModel: false,
  install: { npmLine: "acme install", spec: "acme@1.0.0", codes: { install: "ACME_MISSING", pins: "ACME_PINS" } },
  policy: () => ({ route: () => undefined }),
}, (launch) => { throw new Error("gateway=" + String(launch.provider.gateway)); }) });\n`);
  const needs = { model: gemini, models: { getModel: () => undefined } };
  const base = { [HARNESS_MODULES_ENV]: JSON.stringify([path]), AGENT_MODEL_BASE_URL: `${GW}/v1`, AGENT_MODEL_API_KEY: KEY };
  await assert.rejects(harnessOf({ ...base, ...LITELLM }, "acme").adapter({ ...base, ...LITELLM }, needs), /gateway=litellm/);
  await assert.rejects(harnessOf(base, "acme").adapter(base, needs), /gateway=undefined/);
});
