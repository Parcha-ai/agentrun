// What OpenRouter's generation record says a stopped request cost (openrouter-generation.ts): the figure it is booked at,
// and when there is none, so the booking keeps the stop's bound.
import assert from "node:assert/strict";
import { test } from "node:test";
import { generationCostOf, openRouterGenerationCost } from "../dist/runner/openrouter-generation.js";

test("a record's cost is its total_cost; $0 is a figure; a missing, negative or non-number cost says nothing", () => {
  assert.equal(generationCostOf({ data: { total_cost: 0.0213, is_byok: false } }), 0.0213);
  assert.equal(generationCostOf({ data: { total_cost: 0 } }), 0, "OpenRouter charged nothing");
  for (const data of [{}, { total_cost: null }, { total_cost: -0.01 }, { total_cost: "0.02" }, { total_cost: Number.NaN }]) {
    assert.equal(generationCostOf({ data }), undefined, JSON.stringify(data));
  }
  for (const answer of [undefined, null, "x", {}, { data: null }]) assert.equal(generationCostOf(answer), undefined);
});

test("on the person's own provider key, the cost is OpenRouter's fee plus the provider's charge, or nothing without the latter", () => {
  assert.equal(generationCostOf({ data: { total_cost: 0.001, is_byok: true, upstream_inference_cost: 0.02 } }), 0.001 + 0.02);
  assert.equal(generationCostOf({ data: { total_cost: 0.001, is_byok: true } }), undefined, "the fee alone is not what it cost");
  assert.equal(generationCostOf({ data: { total_cost: 0.001, is_byok: true, upstream_inference_cost: -1 } }), undefined);
});

/** A fetch answering the n-th ask as `answer(n)`, keeping what each asked. */
function asking(answer) {
  const asks = [];
  const fetch = async (url, init = {}) => {
    asks.push({ url: String(url), auth: new Headers(init.headers).get("authorization") });
    return answer(asks.length, init);
  };
  return { asks, fetch };
}
const json = (status, body) => new Response(JSON.stringify(body), { status });

test("asked by the id on the key, again while the record is not there, until it states a cost", async () => {
  const { asks, fetch } = asking((n) => (n < 3 ? json(404, { error: { code: 404 } }) : json(200, { data: { total_cost: 0.0004 } })));
  const usd = await openRouterGenerationCost({ id: "gen-1765-Ab/c", key: "k", base: "https://or.test/api", fetch, waitMs: 10_000 });
  assert.equal(usd, 0.0004);
  assert.equal(asks.length, 3);
  assert.ok(asks.every((a) => a.url === "https://or.test/api/v1/generation?id=gen-1765-Ab%2Fc" && a.auth === "Bearer k"), JSON.stringify(asks));
});

test("a refused key (401, 403) is asked no more; an error or a record with no cost is asked again until the wait ends", async () => {
  for (const status of [401, 403]) {
    const { asks, fetch } = asking(() => json(status, {}));
    assert.equal(await openRouterGenerationCost({ id: "gen-x", key: "k", fetch, waitMs: 10_000 }), undefined);
    assert.equal(asks.length, 1, `${status}`);
  }
  for (const answer of [() => json(502, {}), () => json(200, { data: { total_cost: null } }), () => Promise.reject(new Error("reset"))]) {
    const { asks, fetch } = asking(answer);
    const at = Date.now();
    assert.equal(await openRouterGenerationCost({ id: "gen-x", key: "k", fetch, waitMs: 1_200 }), undefined);
    assert.ok(asks.length >= 2, "asked again");
    assert.ok(Date.now() - at < 5_000, "not past its wait");
  }
});

test("the run's end ends the asking at once: nothing more is asked, and no figure is said", async () => {
  const ending = new AbortController();
  const { asks, fetch } = asking((n) => {
    if (n === 1) setTimeout(() => ending.abort(), 50);
    return json(404, {});
  });
  const at = Date.now();
  assert.equal(await openRouterGenerationCost({ id: "gen-x", key: "k", fetch, waitMs: 60_000, signal: ending.signal }), undefined);
  assert.ok(Date.now() - at < 2_000, `ended at the abort: ${Date.now() - at} ms`);
  assert.equal(asks.length, 1);
  const before = new AbortController();
  before.abort();
  const none = asking(() => json(200, { data: { total_cost: 1 } }));
  assert.equal(await openRouterGenerationCost({ id: "gen-x", key: "k", fetch: none.fetch, signal: before.signal }), undefined);
  assert.equal(none.asks.length, 0, "asked nothing once ended");
});
