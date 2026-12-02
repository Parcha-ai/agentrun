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
