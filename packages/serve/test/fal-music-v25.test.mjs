import assert from "node:assert/strict";
import { test } from "node:test";

import { falMeter, falQuote, falTable } from "../dist/fal-price.js";
import { quoteFalJob } from "../dist/fal-quote.js";

const endpoint = "elevenlabs/music/v2.5";
const price = { unit: "minutes", unit_price: 0.6 };
const prompt = (ms) => ({ prompt: "An instrumental", music_length_ms: ms });
const plan = (...ms) => ({
  composition_plan: { chunks: ms.map((duration_ms) => ({ duration_ms, text: "[Verse]", positive_styles: ["folk"] })) },
});

for (const [input, minutes] of [
  [prompt(3000), 1], [prompt(59_999), 1], [prompt(60_000), 1], [prompt(60_001), 2], [prompt(600_000), 10],
  [plan(30_000, 30_000), 1], [plan(30_000, 30_001), 2], [plan(...Array(30).fill(20_000)), 10],
  [plan(120_000, 3000), 3],
]) {
  test(`Music v2.5 rounds the whole song to ${minutes} min for ${input.music_length_ms ?? input.composition_plan.chunks.map((c) => c.duration_ms).join("+")} ms`, async () => {
    const quote = await quoteFalJob({ endpoint, input, price });
    assert.equal(quote.units, minutes, JSON.stringify(quote));
    assert.equal(quote.unit, "minutes");
    assert.equal(quote.usd, minutes * 60 / 100);
    assert.doesNotMatch(quote.words, /^estimated:/);
    const meter = falMeter();
    const held = await meter.quote("run_model", { endpoint_id: endpoint, input }, async (tool) => {
      assert.equal(tool, "get_pricing");
      return { structuredContent: { prices: [{ ...price, endpoint_id: endpoint, currency: "USD" }] } };
    }, new AbortController().signal);
    assert.equal(held.holdUsd, quote.usd);
  });
}

test("Music v2.5 needs one reliable song length", async () => {
  for (const input of [
    { prompt: "Choose the length" }, { duration: 120 }, { music_length_ms: 30_000 },
    prompt(2999), prompt(600_001), prompt(3000.5), prompt("60000"), prompt(null),
    plan(), plan(2999, 10_000), plan(120_001), plan(3000.1), plan("3000"), plan(...Array(31).fill(3000)),
    plan(...Array(6).fill(110_000)), { composition_plan: { chunks: [null] } },
    { composition_plan: { sections: [{ duration_ms: 5000 }] } },
    { ...prompt(3000), ...plan(120_000) }, { prompt: "x", ...plan(60_000) },
  ]) {
    const quote = await quoteFalJob({ endpoint, input, price });
    assert.ok(quote.unpriceable, JSON.stringify({ input, quote }));
  }
});

test("Music v2.5 uses the stated minute rate and refuses a different unit", async () => {
  const quote = (unit) => falQuote(endpoint, prompt(65_000), { unit, unitPrice: 0.7 });
  assert.equal((await quote("minutes")).usd, 1.4);
  for (const unit of ["seconds", "images"]) assert.ok((await quote(unit)).unpriceable);
});

test("the price table lists only minutes for Music v2.5", () => {
  const entry = falTable().endpoints.find((row) => row.endpoint === endpoint);
  assert.deepEqual(entry.units, ["minutes"]);
});
