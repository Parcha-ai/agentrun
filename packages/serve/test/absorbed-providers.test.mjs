// The providers this server pays itself, apart from a run's cap: its decision provider and its web providers by
// default; AGENTRUN_ABSORBED_PROVIDERS replaces the list, and empty holds every provider to the cap.
import assert from "node:assert/strict";
import { test } from "node:test";
import { absorbedProviders } from "../dist/prices.js";

test("the default absorbs jev, typesafe and the web providers, never a model or tool provider", () => {
  assert.deepEqual([...absorbedProviders({})].sort(), ["exa", "firecrawl", "jev", "parallel", "typesafe"]);
});

test("AGENTRUN_ABSORBED_PROVIDERS replaces the list; empty absorbs none", () => {
  assert.deepEqual([...absorbedProviders({ AGENTRUN_ABSORBED_PROVIDERS: " jev , exa" })], ["jev", "exa"]);
  assert.equal(absorbedProviders({ AGENTRUN_ABSORBED_PROVIDERS: "" }).size, 0);
});
