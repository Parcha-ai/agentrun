// Every provider a step names as who charges for it (its `chargedBy`) is one an allowance may name: a provider GET
// /settings/prices lists, or a model key's provider (prices.ts budgetProviders), in the same case and spelling. An
// allowance pays only the steps whose chargedBy is its provider letter for letter, so a step named any other way would
// draw on time or other while its allowance sat unused. A computer's time names its provider's id (compute-cost.ts), a
// browser's its vendor (browser-cost.ts), a model request the provider its route goes through: the key it is sent on
// (run-limits.ts providerOfNamed of its route's `named`), never its model's maker. The names here are read from the
// server's own lists, never written out.
import assert from "node:assert/strict";
import { test } from "node:test";
import { PROVIDERS } from "@parcha/agentrun-computer";
import { budgetLinesOf, drawsOf } from "@parcha/agentrun-kernel/kernel/cap";

const { budgetProviders } = await import("../dist/prices.js");
const { BROWSER_VENDOR_IDS } = await import("../dist/tool-plane.js");
const { MODEL_KEYS, chooseModel } = await import("../dist/model.js");
const { providerOfNamed } = await import("../dist/run-limits.js");
const { PLAN_PROVIDER } = await import("../dist/chatgpt-plan.js");
const { CLAUDE_LOGIN_PROVIDER } = await import("../dist/claude-login.js");

const known = budgetProviders({});

test("each computer provider's time is charged under a name an allowance takes", () => {
  assert.ok(PROVIDERS.length > 0);
  for (const entry of PROVIDERS) assert.ok(known.has(entry.id), `${entry.id} is no provider an allowance takes: ${[...known].sort().join(", ")}`);
});

test("each browser vendor's session time is charged under a name an allowance takes", () => {
  assert.ok(BROWSER_VENDOR_IDS.length > 0);
  for (const id of BROWSER_VENDOR_IDS) assert.ok(known.has(id), `${id} is no provider an allowance takes: ${[...known].sort().join(", ")}`);
});

test("a model request is charged by the key its route goes through, each key's provider an allowance takes", async () => {
  for (const key of MODEL_KEYS) {
    assert.ok(known.has(key.id), `${key.id}'s key is no provider an allowance takes`);
    // A server with that key alone: its default model's route goes through that key, and its request names it.
    const chosen = await chooseModel({ [key.field]: "sk-test" }, undefined);
    assert.ok(!("why" in chosen), `${key.id}: ${chosen.why}`);
    assert.equal(providerOfNamed(`${chosen.model.provider}/${chosen.model.modelId}`), key.id, `${key.id}'s route names ${chosen.model.provider}`);
  }
});

test("a model another provider makes, sent on a router's key, is charged by the router, not its maker", async () => {
  const router = MODEL_KEYS.find((key) => key.byVendor);
  assert.ok(router, "a key that routes other makers' models");
  const chosen = await chooseModel({ [router.field]: "sk-test" }, router.model);
  assert.ok(!("why" in chosen), chosen.why);
  const maker = router.model.split("/")[1];
  assert.ok(MODEL_KEYS.some((key) => key.id === maker), `${router.model} is a model another key's provider makes`);
  assert.equal(providerOfNamed(`${chosen.model.provider}/${chosen.model.modelId}`), router.id);
});

test("a plan sign-in bills its owner's plan: its provider is no allowance, so its requests draw on none", () => {
  for (const plan of [PLAN_PROVIDER, CLAUDE_LOGIN_PROVIDER]) assert.equal(known.has(plan), false, `${plan} is a plan, not a provider an allowance takes`);
});

test("a Claude model sent through a router charges the router, and never draws on its maker's allowance", async () => {
  const router = MODEL_KEYS.find((key) => key.byVendor);
  const maker = MODEL_KEYS.find((key) => key.id !== router.id && router.byVendor[key.id] && key.harnesses.includes("claude-agent"));
  assert.ok(maker, "a maker whose models the router serves, Claude's");
  // Asked for on the router by name, on a server with both keys: it goes through the router, on the router's key.
  const ref = `${router.id}/${router.byVendor[maker.id]}`;
  const chosen = await chooseModel({ [router.field]: "sk-test", [maker.field]: "sk-test" }, ref);
  assert.ok(!("why" in chosen), `${ref}: ${chosen.why}`);
  const chargedBy = providerOfNamed(`${chosen.model.provider}/${chosen.model.modelId}`);
  assert.equal(chargedBy, router.id, `${ref} goes through ${chosen.model.provider}`);
  // A run with an allowance for the maker and one for the router: the request draws on the router's, never the maker's.
  const lines = budgetLinesOf({ timeUsd: 0, otherUsd: 1, allowances: [{ provider: maker.id, usd: 1 }, { provider: router.id, usd: 1 }] }, 3);
  assert.deepEqual(drawsOf(lines, { chargedBy }, 0.5), [{ budget: { allowance: router.id }, usd: 0.5 }], `${ref}'s draws`);
});
