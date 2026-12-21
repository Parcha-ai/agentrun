// FLUX.1 [pro] (legacy), fal-ai/flux-pro, bills per megapixel at $0.05, rounded up to whole megapixels (its model
// page), but fal's pricing API names no price for it: it is deprecated and unlisted. Each job is priced at the price its
// model page states (FAL_OMITTED_PRICES) from its image_size and num_images, held and booked at that, and a price fal's
// pricing API does state wins over the table. A hosted bill adds its margin on top: at x2.0, $0.10 a megapixel.
// get_pricing is faked; no live fal call.
import assert from "node:assert/strict";
import { test } from "node:test";

const load = () => import("../dist/fal-price.js");
const signal = new AbortController().signal;
const FLUX_PRO = "fal-ai/flux-pro";
const ROW = { unit: "megapixels", unitPrice: 0.05 };
const noEntry = async (tool) => {
  assert.equal(tool, "get_pricing");
  return { structuredContent: { prices: [] } };
};
const done = (width, height) => ({ content: [{ type: "text", text: JSON.stringify({ request_id: "00000000-0000-4000-8000-0000000000f1", status: "completed", result: { images: [{ url: "https://v3.fal.media/files/out.png", width, height }] } }) }] });

test("FAL_OMITTED_PRICES names fal-ai/flux-pro at $0.05 a megapixel", async () => {
  const { FAL_OMITTED_PRICES } = await load();
  assert.deepEqual(FAL_OMITTED_PRICES.get(FLUX_PRO), ROW);
});

// [input, whole megapixels, USD at x1]
const priced = [
  [{ prompt: "a fox", image_size: "square_hd" }, 1, 0.05],
  [{ prompt: "a fox", image_size: { width: 1440, height: 1440 } }, 2, 0.1],
  [{ prompt: "a fox", image_size: "landscape_16_9", num_images: 3 }, 3, 0.15],
];
for (const [input, megapixels, usd] of priced) {
  test(`falQuote prices fal-ai/flux-pro ${JSON.stringify(input.image_size)} x${input.num_images ?? 1} at ${megapixels} whole megapixels, $${usd}`, async () => {
    const { falQuote } = await load();
    const quote = await falQuote(FLUX_PRO, input, ROW);
    assert.ok("usd" in quote, JSON.stringify(quote));
    assert.equal(quote.unit, "megapixels");
    assert.equal(quote.units, megapixels);
    assert.equal(quote.usd, usd, quote.words);
    assert.equal(Math.round(((quote.usd * 2) / quote.units) * 100) / 100, 0.1, "at a x2.0 margin, $0.10 a megapixel");
  });
}

test("the meter holds a fal-ai/flux-pro job at its model page's price when get_pricing lists no entry, and books it by whole megapixel", async () => {
  const { falMeter } = await load();
  const metered = await falMeter().quote("run_model", { endpoint_id: FLUX_PRO, input: { prompt: "a fox", image_size: { width: 1440, height: 1440 } } }, noEntry, signal);
  assert.equal(metered.unpriceable, undefined, metered.unpriceable);
  assert.equal(metered.holdUsd, 0.1, metered.basis);
  assert.match(metered.basis, /names no price/);
  assert.equal(metered.chargeOf(done(1440, 1440)), 0.1, "1440x1440 booked as 2 whole megapixels");
});

test("a price fal's pricing API states for fal-ai/flux-pro wins over the table", async () => {
  const { falMeter } = await load();
  const states = async () => ({ structuredContent: { prices: [{ endpoint_id: FLUX_PRO, unit: "megapixels", unit_price: 0.04, currency: "USD" }] } });
  const metered = await falMeter().quote("run_model", { endpoint_id: FLUX_PRO, input: { prompt: "a fox", image_size: "square_hd" } }, states, signal);
  assert.equal(metered.holdUsd, 0.04, metered.basis);
});
