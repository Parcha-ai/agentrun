// Model page and OpenAPI for kling/v4.5-preview/image-to-video. No network reads.
import assert from "node:assert/strict";
import { after, test } from "node:test";

import { falMeter, falQuote, FAL_OMITTED_PRICES } from "../dist/fal-price.js";
import { quoteFalJob } from "../dist/fal-quote.js";

// Discovery can convert a failed fetch into an unpriceable answer. Count even
// those attempts so an assertion on an unpriceable result cannot hide a read.
const originalFetch = globalThis.fetch;
let attempts = 0;
globalThis.fetch = async () => {
  attempts++;
  throw new Error("offline test");
};
after(() => { globalThis.fetch = originalFetch; });

const endpoint = "kling/v4.5-preview/image-to-video";
const price = { unit: "seconds", unitPrice: 0.197 };
const input = { prompt: "Clouds moving", start_image_url: "https://v3.fal.media/files/clouds.jpg" };
const noSchema = {
  ruleFor: async () => { throw new Error("the model has its own duration rule"); },
};
const missingPrice = async (tool) => {
  assert.equal(tool, "get_pricing");
  return { structuredContent: { prices: [] } };
};

for (const [settings, seconds, resolution, usd] of [
  [{}, 10, "1080p", 1.97],
  [{ resolution: "480p" }, 10, "480p", 0.49],
  [{ duration: 5, resolution: "480p" }, 5, "480p", 0.245],
  [{ duration: 5, resolution: "1080p" }, 5, "1080p", 0.985],
  [{ duration: 3 }, 3, "1080p", 0.591],
  [{ duration: 45, resolution: "480p" }, 45, "480p", 2.205],
  [{ duration: 45 }, 45, "1080p", 8.865],
]) {
  test(`Kling preview quotes ${JSON.stringify(settings)} in video seconds`, async () => {
    const body = Object.freeze({ ...input, ...settings });
    const quote = await quoteFalJob({
      endpoint, input: body, price: { unit: "seconds", unit_price: price.unitPrice },
    });
    assert.equal(quote.usd, usd, JSON.stringify(quote));
    assert.equal(quote.units, seconds);
    assert.equal(quote.unit, "seconds");
    if (resolution === "480p") assert.match(quote.words, /480p/);
    assert.doesNotMatch(quote.words, /^estimated:/);
  });
}

test("an absent price has a fallback only for the exact image-to-video model", () => {
  assert.deepEqual(FAL_OMITTED_PRICES.get(endpoint), price);
  for (const other of [
    "fal-ai/kling-video/v4.5-preview/image-to-video",
    "kling/v4.5-preview/draft-to-video",
    "kling/v4.5-preview/text-to-video",
    endpoint + "/fast",
  ]) assert.equal(FAL_OMITTED_PRICES.has(other), false);
});

test("the quote and the meter agree when the price list omits the model", async () => {
  for (const resolution of ["1080p", "480p"]) {
    const job = { ...input, duration: 24, resolution };
    const quote = await falQuote(endpoint, job, price, { lengths: noSchema });
    const meter = await falMeter({ lengths: noSchema }).quote("run_model", { endpoint_id: endpoint, input: job }, missingPrice, new AbortController().signal);
    assert.equal(meter.unpriceable, undefined);
    assert.equal(meter.holdUsd, resolution === "480p" ? 1.176 : 4.728);
    assert.equal(meter.holdUsd, quote.usd);
    assert.match(meter.basis, /names no price/);
  }
});

test("each resolution keeps its rate for every supported duration", async () => {
  for (const [resolution, mills] of [["480p", 49], ["1080p", 197]]) {
    for (let duration = 3; duration <= 45; ++duration) {
      const quote = await falQuote(endpoint, { ...input, duration, resolution }, price, { lengths: noSchema });
      assert.equal(quote.usd, duration * mills / 1000);
      assert.equal(quote.units, duration);
    }
  }
});

test("automatic or invalid lengths and unsupported resolutions have no exact quote", async () => {
  for (const settings of [
    ...[null, 0, 2, 46, 4.5, "5", true].map(duration => ({ duration })),
    ...[null, "720p", "4k", 480].map(resolution => ({ resolution, duration: 10 })),
  ]) {
    const answer = await falQuote(endpoint, { ...input, ...settings }, price, { lengths: noSchema });
    assert.ok(answer.unpriceable, JSON.stringify(settings));
  }
  const other = await falQuote(endpoint, { ...input, duration: 10 }, { ...price, unit: "images" });
  assert.ok(other.unpriceable);
});

test("a prompt-selected duration is never an exact charge with estimation enabled", async () => {
  const quote = await falQuote(endpoint, { ...input, duration: null }, price, {
    estimate: true,
    lengths: { ...noSchema, worstFor: async () => ({
      seconds: { seconds: 45, from: "duration maximum" },
      outputs: { n: 1, from: "one video" },
      megapixels: { why: "billed in seconds" },
    }) },
  });
  assert.match(quote.words, /^estimated:/);
  assert.equal(quote.usd, 8.865);
});

test("no Kling quote or meter attempted network discovery", () => {
  assert.equal(attempts, 0);
});
