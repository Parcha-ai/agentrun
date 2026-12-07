// The script that writes trustedrouter-models.ts from TrustedRouter's public model list: how one listed model becomes a
// row, and which are left out because a token price cannot hold them. No request is sent.
import assert from "node:assert/strict";
import { test } from "node:test";
import { cacheWriteOf, rowOf, unpriceable } from "../scripts/trustedrouter-models.mjs";

const catalog = { contextWindow: 200000, maxTokens: 64000, cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 } };
const entry = (pricing, more = {}) => ({ id: "anthropic/claude-test", pricing, ...more });

test("a row is TrustedRouter's price per million tokens, a cache write it does not list held at OpenRouter's scaled to its input price", () => {
  const row = rowOf(entry({ prompt: "0.000003165", completion: "0.000015825", input_cache_read: "0.0000003165" }, { context_length: 1000000, top_provider: { max_completion_tokens: 128000 } }), catalog);
  assert.deepEqual(row, { contextWindow: 1000000, maxTokens: 128000, cost: { input: 3.165, output: 15.825, cacheRead: 0.3165, cacheWrite: 3.95625 } });
  assert.equal(cacheWriteOf(undefined, 2, { cost: { input: 0, cacheWrite: 0 } }), 2, "no catalog price: the input price, never $0");
  assert.equal(cacheWriteOf(4, 2, catalog), 4, "a listed price is taken as listed");
  assert.equal(rowOf(entry({ prompt: "-1", completion: "0" }), catalog), undefined, "a router that picks per request has no price");
});

test("a prompt tier the list prices only by input moves its cache prices with it", () => {
  const row = rowOf(entry({ prompt: "0.00003", completion: "0.00018", input_cache_read: "0.000003", tiers: [{ max_prompt_tokens: 272000, prompt: "0.00003" }, { prompt: "0.00006", completion: "0.00027" }] }), catalog);
  assert.deepEqual(row.cost.tiers, [{ inputTokensAbove: 272000, input: 60, output: 270, cacheRead: 6, cacheWrite: 75 }]);
});

test("a model priced past what a token price holds is left out", () => {
  const base = { prompt: "0.000001", completion: "0.000002" };
  assert.equal(unpriceable(entry(base)), undefined);
  assert.equal(unpriceable(entry({ ...base, request: "0.01" })), "a per-request fee");
  assert.equal(unpriceable(entry(base, { trustedrouter: { minimum_charge_microdollars: 1000 } })), "a minimum charge");
  assert.equal(unpriceable(entry({ ...base, prompt_max: "0.000004" })), "a price that can rise past the listed one");
  assert.equal(unpriceable(entry({ ...base, prompt_max: "0.000001" })), undefined, "a max at the listed price");
  assert.equal(unpriceable(entry({ ...base, tiers: [{ prompt: "0.000001" }, { prompt: "0.000002" }] })), "a prompt tier with no bound");
});
