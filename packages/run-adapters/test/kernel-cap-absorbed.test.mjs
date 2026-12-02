// A provider the host absorbs (runCap's `absorbs`: a platform's own decision or web provider, paid by the host): its
// steps are never refused for the run's budget, and what they spend counts against neither the run's cap nor an
// allowance. Each is still booked, under its provider.
import assert from "node:assert/strict";
import { test } from "node:test";
import { RUNNER_RECORDS } from "@parcha/agentrun-kernel";
import { memorySessionStore } from "@parcha/agentrun-kernel/testing";
import * as cap from "../dist/kernel/cap/index.js";

const MODEL_SESSION = "run:run-1";
/** A model at $1 a million input tokens, its output free, charged by openai. */
const MODEL = { id: "m", api: "openai", price: { input: 1, output: 0 }, outputCeiling: 100, chargedBy: "openai" };
const near = (actual, expected, what) => assert.ok(typeof actual === "number" && Math.abs(actual - expected) < 1e-9, `${what}: ${actual}, not ${expected}`);
const capOf = (store, capUsd, options = {}) => cap.runCap({ sessions: store, capUsd: () => capUsd, modelOf: (id) => (id === MODEL.id ? MODEL : undefined), ...options });
const jevStep = (n) => ({ id: `jev#${n}`, name: "jev's decision", holdUsd: 0.01, basis: "Jev's published price", call: "c1", chargedBy: "jev" });
const ask = (run, turn, usd) => run.before({ key: MODEL_SESSION, label: MODEL_SESSION, model: MODEL.id, turn, maxTurns: null, spentUsd: 0, inputTokensMax: Math.round(usd * 1e6) });
const refusal = (promise) => promise.then(() => undefined, (error) => error);

test("a $0-pool run whose only allowance is openai's: jev's step is refused, unless the host absorbs jev", async () => {
  const allowances = () => [{ provider: "openai", usd: 1 }];
  const plain = capOf(memorySessionStore(), 1, { allowances });
  const store = memorySessionStore();
  const refused = await refusal((await plain.tools(await store.open(cap.TOOL_SESSION))).admit(jevStep(1)));
  assert.ok(refused instanceof cap.CapRefused && /jev has no allowance/.test(refused.message), `not absorbed: refused in the cap's words: ${refused ?? "admitted"}`);

  const absorbedStore = memorySessionStore();
  const run = capOf(absorbedStore, 1, { allowances, absorbs: (provider) => provider === "jev" });
  const tools = await run.tools(await absorbedStore.open(cap.TOOL_SESSION));
  for (const n of [1, 2, 3]) {
    await tools.admit(jevStep(n));
    await tools.settle(`jev#${n}`, 0.01);
  }
  near(tools.spentUsd(), 0.03, "each absorbed step is booked");
  const records = (await absorbedStore.read(cap.TOOL_SESSION)).filter((r) => r.kind === RUNNER_RECORDS.request).map((r) => r.data.charged_by);
  assert.deepEqual(records, ["jev", "jev", "jev"], "each is booked under its provider");
  // openai's whole allowance is still openai's: what jev spent drew none of it.
  const model = await ask(run, 1, 0.999);
  assert.ok(!(model && "refuse" in model), `a model request that fits openai's allowance is sent: ${JSON.stringify(model)}`);
});

test("a run with a cash cap and no allowances: an absorbed provider's spend is not the cap's, and a step past the cap is still booked", async () => {
  const store = memorySessionStore();
  const run = capOf(store, 1, { absorbs: (provider) => provider === "jev" });
  const tools = await run.tools(await store.open(cap.TOOL_SESSION));
  await tools.admit({ ...jevStep(1), holdUsd: 0.6 });
  await tools.settle("jev#1", 0.6);
  const model = await ask(run, 1, 0.9);
  assert.ok(!(model && "refuse" in model), `a $0.90 request fits the $1 cap beside $0.60 absorbed: ${JSON.stringify(model)}`);
  // Past the cap: an absorbed step is never refused for the run's budget.
  await tools.admit({ ...jevStep(2), holdUsd: 5 });
  // A provider the host does not absorb is held to the cap as ever.
  const other = await refusal(tools.admit({ id: "p#1", name: "a priced tool", holdUsd: 5, basis: "its price", call: "c1", chargedBy: "monid" }));
  assert.ok(other instanceof cap.CapRefused, `a step charged by another provider is refused past the cap: ${other ?? "admitted"}`);
});

test("an absorbed provider that also has an allowance: its spend frees no pool room for another provider", async () => {
  const store = memorySessionStore();
  const run = capOf(store, 10, { allowances: () => [{ provider: "openai", usd: 2 }, { provider: "anthropic", usd: 8 }], absorbs: (provider) => provider === "openai" });
  const tools = await run.tools(await store.open(cap.TOOL_SESSION));
  await tools.admit({ id: "o#1", name: "an absorbed charge", holdUsd: 1, basis: "its price", call: "c1", chargedBy: "openai" });
  await tools.settle("o#1", 1);
  const over = await refusal(tools.admit({ id: "a#1", name: "anthropic's step", holdUsd: 8.5, basis: "its price", call: "c1", chargedBy: "anthropic" }));
  assert.ok(over instanceof cap.CapRefused, `anthropic's $8.50 does not fit its $8 allowance and a $0 pool: ${over ?? "admitted"}`);
});
