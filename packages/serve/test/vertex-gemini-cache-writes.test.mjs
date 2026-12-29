// Vertex bills a cache write on Gemini Helium, Gemini 4 Hydrogen and Gemini 4 Neon from 2027-01-12 ("Pricing for cache
// write effective January 12, 2027": $2.0625, $2.0625 and $4.125 per million tokens off `global`, 1.25x input), and
// Gemini 4 Argon and Carbon list none. Neither Vertex nor a gateway calling it reports the tokens a request writes, and
// the page does not say an implicit cache's writes are billed. So from that date a run's catalog carries the write rate
// on those google-vertex rows (and the gateway's ids, which take Vertex's row): a hold prices fresh input at the dearer
// rate and is never under Vertex's bill, while an answer is booked as it reports, a write only when one is reported.
// Before the date every row is as it was. The date is read per catalog, so these rows set the clock (node:test's mock).

import assert from "node:assert/strict";
import { mock, test } from "node:test";
import { builtinModels } from "@earendil-works/pi-ai/providers/all";
import { pricingOf } from "@parcha/agentrun-kernel/kernel/cap";
import { priceOf } from "../dist/adapters.js";
import { VERTEX_GEMINI_WRITES, VERTEX_GEMINI_WRITES_FROM, withLocalModels } from "../dist/local-models.js";
import { gatewayBilledCost, MODEL_PROVIDER, runModels } from "../dist/model.js";

const BEFORE = Date.parse("2027-01-11T23:59:59Z");
const FROM = Date.parse("2027-01-12T00:00:00Z");
const GATEWAY = { AGENT_MODEL_BASE_URL: "http://127.0.0.1:9/v1", AGENT_MODEL_GATEWAY_CACHE_WRITES: "uncached" };
const VERTEX_KEY = { GOOGLE_CLOUD_API_KEY: "not-a-secret" };
/** Vertex's non-global prices, USD per million tokens: input and its cache write from 2027-01-12. */
const WRITTEN = { "gemini-helium": [1.65, 2.0625], "gemini-4-hydrogen": [1.65, 2.0625], "gemini-4-neon": [3.3, 4.125] };

const near = (actual, expected, what) => assert.ok(Math.abs(actual - expected) < 1e-12, `${what}: ${actual} vs ${expected}`);

/** `body` run with the clock at `now` (Date only), whatever it throws. */
async function at(now, body) {
  mock.timers.enable({ apis: ["Date"], now });
  try {
    return await body();
  } finally {
    mock.timers.reset();
  }
}

test("the write date is 2027-01-12T00:00Z, and the rows carry Vertex's non-global write prices for Helium, Hydrogen and Neon on google-vertex alone", () => {
  assert.equal(VERTEX_GEMINI_WRITES_FROM, FROM);
  assert.deepEqual(
    VERTEX_GEMINI_WRITES.map(({ provider, id, cacheWrite }) => [provider, id, cacheWrite]),
    Object.entries(WRITTEN).map(([id, [, write]]) => ["google-vertex", id, write]),
  );
  for (const [id, [input, write]] of Object.entries(WRITTEN)) near(write, input * 1.25, `${id}: 1.25x input`);
});

test("the catalog prices no Gemini write before 2027-01-12 and Vertex's from then, on google-vertex only; Argon, Carbon, Google and OpenRouter never", () => {
  for (const [when, writes] of [[BEFORE, false], [FROM, true]]) {
    const models = withLocalModels(builtinModels(), when);
    for (const [id, [input, write]] of Object.entries(WRITTEN)) {
      const cost = models.getModel("google-vertex", id)?.cost;
      assert.ok(cost, `google-vertex/${id} is listed`);
      assert.equal(cost.input, input, `${id}: input unchanged`);
      assert.equal(cost.cacheWrite, writes ? write : 0, `google-vertex/${id} at ${new Date(when).toISOString()}`);
      assert.equal(models.getModel("google", id)?.cost.cacheWrite, 0, `google/${id}: AI Studio lists no write`);
    }
    assert.equal(models.getModel("openrouter", "google/gemini-helium")?.cost.cacheWrite, 0, "OpenRouter lists no write");
    for (const id of ["gemini-4-argon", "gemini-4-carbon"]) assert.equal(models.getModel("google-vertex", id)?.cost.cacheWrite, 0, `${id}: Vertex lists no write`);
  }
});

test("a hold on Vertex's Gemini, on the gateway and on a Vertex key, prices a million fresh input tokens at the input rate on 2027-01-11 and at the write rate from 2027-01-12", async () => {
  for (const [id, [input, write]] of Object.entries(WRITTEN)) {
    for (const [env, ref, where] of [[GATEWAY, `${MODEL_PROVIDER}/${id}`, "gateway"], [VERTEX_KEY, `google-vertex/${id}`, "vertex"]]) {
      for (const [when, rate] of [[BEFORE, input], [FROM, write]]) {
        const cost = await at(when, async () => {
          const { models, model } = await runModels(env, ref);
          assert.equal(model.modelId, id, `${where}/${id}`);
          return models.getModel(model.provider, model.modelId).cost;
        });
        near(pricingOf(cost)(1_000_000, 0), rate, `${where}/${id} held at ${new Date(when).toISOString()}`);
      }
    }
  }
});

test("from 2027-01-12 a Gemini answer is booked as it reports: uncached input at the input rate when it reports no write, a reported write at the write rate", async () => {
  const usage = { input: 40_000, cacheRead: 60_000, output: 1_000 };
  for (const [id, [input, write]] of Object.entries(WRITTEN)) {
    for (const [env, ref, where] of [[GATEWAY, `${MODEL_PROVIDER}/${id}`, "gateway"], [VERTEX_KEY, `google-vertex/${id}`, "vertex"]]) {
      await at(FROM, async () => {
        const { models, model } = await runModels(env, ref);
        const cost = models.getModel(model.provider, model.modelId).cost;
        const price = priceOf({ model, models });
        near(price(id, usage), (usage.input * input + usage.cacheRead * cost.cacheRead + usage.output * cost.output) / 1e6, `${where}/${id}: no write reported`);
        const reported = { input: 10_000, cacheRead: 60_000, cacheWrite: 30_000, output: 1_000 };
        near(price(id, reported), (10_000 * input + 60_000 * cost.cacheRead + 30_000 * write + 1_000 * cost.output) / 1e6, `${where}/${id}: writes reported`);
      });
    }
  }
});

test("the gateway's write rule, on for the host, never moves a Gemini answer: its row's write is held, not booked", async () => {
  await at(FROM, async () => {
    const { models, model } = await runModels(GATEWAY, `${MODEL_PROVIDER}/gemini-helium`);
    const helium = models.getModel(model.provider, model.modelId);
    assert.equal(helium.api, "openai-responses", "Gemini takes the gateway's Responses wire, where the rule applies");
    assert.ok(helium.cost.cacheWrite > helium.cost.input, "its row prices a write dearer than input");
    assert.equal(gatewayBilledCost(helium, helium.cost, { input: 10 }), helium.cost, "not moved");
    for (const id of ["gemini-helium", "google/gemini-helium", "agent-model/gemini-4-neon"]) assert.equal(gatewayBilledCost({ ...helium, id }, helium.cost, { input: 10 }), helium.cost, id);
    const { models: others, model: sol } = await runModels(GATEWAY, `${MODEL_PROVIDER}/gpt-6-sol`);
    const marked = others.getModel(sol.provider, sol.modelId);
    assert.notEqual(gatewayBilledCost(marked, marked.cost, { input: 10 }), marked.cost, "gpt-6-sol still moved: the rule itself stands");
  });
});
