// A run under a ceiling whose own model key cuts a request parks for the least cap that sends it whole, and its host's
// raise to that cap grows the key by serve's own rule (raisedLimits, then modelKeyUsdOf: the key is the budgets'
// other_usd and the allowances billed on it), so the request is sent whole after one park, whatever the run's rates.
import assert from "node:assert/strict";
import { test } from "node:test";
import { beforeRequestOf, parkOf } from "@parcha/agentrun-kernel/kernel/cap";
import { limitsSumUsd, modelKeyUsdOf, raisedLimits } from "../dist/run-limits.js";

/** Gemini 4 Neon at $3.30 in, $16.50 out: 20,000 input tokens and 32,000 output are $0.594 whole. */
const NEON = Object.freeze({ id: "gemini-4-neon", api: "gemini-generate", price: { input: 3.3, output: 16.5, cacheRead: 0.165, cacheWrite: 0 }, outputCeiling: 32_000 });
const asked = { model: NEON.id, key: "s", label: "s", turn: 1, maxTurns: null, inFlight: [], inputTokensMax: 20_000, outputTokensAsked: 32_000, outputTokensLeast: 1_024, spentUsd: 0.2 };
const known = () => new Set();

for (const rate of [2, 0.5]) test(`a key cut on a run with rates (cap rate ${rate}, key rate 1) is sent whole after one raise, its key grown by serve's own rule`, async () => {
  // $3 of budgets, $2.70 of them computer time: the key is the $0.30 left for model requests, $0.20 of it spent.
  const launched = { timeUsd: 2.7, otherUsd: 0.3, allowances: [] };
  const judge = (limits) => beforeRequestOf({ capUsd: () => limitsSumUsd(limits), modelOf: () => NEON, rateOf: () => rate, keyRateOf: () => 1, modelKeyUsd: () => modelKeyUsdOf(limits, new Set()), keyGrows: () => true })(asked);
  const room = await judge(launched);
  assert.equal(room.forGood, false, JSON.stringify(room));
  const park = parkOf({ message: room.refuse, forGood: room.forGood, figures: room.figures }, 3);
  assert.equal(park.pending.least_cap_usd, 3.5, JSON.stringify(park.pending));
  // The host raises the cap to that least cap through other_usd, as a raise of the budgets does.
  const raised = raisedLimits(launched, { limits: { other_usd: launched.otherUsd + park.pending.least_cap_usd - 3 }, max_cost_usd: park.pending.least_cap_usd }, known);
  assert.ok(raised.limits, JSON.stringify(raised));
  const sent = await judge(raised.limits);
  assert.ok(!("refuse" in sent), `sent at $${raised.capUsd}, never parked again: ${JSON.stringify(sent)}`);
  assert.equal(sent.outputTokensMax, asked.outputTokensAsked, "sent whole");
});
