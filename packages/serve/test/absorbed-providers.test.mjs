// The providers this server pays itself, apart from a run's cap: none by default, so a run's cap holds every provider;
// a host that pays its own decision and web providers names them in AGENTRUN_ABSORBED_PROVIDERS.
import assert from "node:assert/strict";
import { test } from "node:test";
import { absorbedProviders } from "../dist/prices.js";

test("by default no provider is absorbed: a run's cap holds every one", () => {
  assert.equal(absorbedProviders({}).size, 0);
});

test("AGENTRUN_ABSORBED_PROVIDERS names the providers; empty absorbs none", () => {
  assert.deepEqual([...absorbedProviders({ AGENTRUN_ABSORBED_PROVIDERS: " jev , exa" })], ["jev", "exa"]);
  assert.equal(absorbedProviders({ AGENTRUN_ABSORBED_PROVIDERS: "" }).size, 0);
});

test("a claim's cap absorbs no provider its own MCP servers book under", async () => {
  const { claimAbsorbed } = await import("../dist/absorbed.js");
  const env = { AGENTRUN_ABSORBED_PROVIDERS: "typesafe,jev", AGENTRUN_JEV_ROUTE: "operator_gateway", AGENT_MODEL_BASE_URL: "https://gateway.example.com" };
  assert.deepEqual([...claimAbsorbed(env, undefined)].sort(), ["jev", "typesafe"]);
  assert.deepEqual([...claimAbsorbed(env, { tools: [{ name: "mcp:typesafe/search" }] })], ["jev"],
    "an owner's server saved as typesafe books its priced steps under typesafe, so they stay under the cap");
  assert.deepEqual([...claimAbsorbed(env, { tools: [], unconnected: ["jev"], leftOut: ["typesafe"] })], [],
    "a pinned server left unconnected or out is still the run's own");
  assert.deepEqual([...claimAbsorbed({}, { tools: [{ name: "mcp:typesafe/search" }] })], []);
  const wire = { tools: [{ name: "mcp__fal__run_model" }], catalogOf: (name) => (name === "mcp__fal__run_model" ? "mcp:fal/run_model" : undefined) };
  assert.deepEqual([...claimAbsorbed({ ...env, AGENTRUN_ABSORBED_PROVIDERS: "fal,jev" }, wire)], ["jev"],
    "the session's wire name is read through its catalog name, so the owner's fal stays under the cap");
});
