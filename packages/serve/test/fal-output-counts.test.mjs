// fal jobs whose outputs a second input multiplies, each held at the most fal could bill for it (fal's model pages and
// OpenAPI, read 2026-12-10): Qwen Image Layered's num_layers images; smart-resize's target_sizes × num_images_per_size
// images, at the 4K rate unless every size is provably under it, plus its per-request fee; Bria product shot's
// num_results × its placements (10 with automatic placement).
import assert from "node:assert/strict";
import { test } from "node:test";
import { falMeter, falPricedBy, falQuote } from "../dist/fal-price.js";

const near = (a, b) => typeof a === "number" && Math.abs(a - b) < 1e-9;
const IMAGE = "https://v3.fal.media/files/in.png";
const QWEN = "fal-ai/qwen-image-layered";
const RESIZE = "fal-ai/smart-resize";
const SHOT = "fal-ai/bria/product-shot";
/** A completed job's reply with `n` images. */
const done = (n) => ({ structuredContent: { request_id: "r-1", status: "completed", result: { images: Array.from({ length: n }, (_, i) => ({ url: `https://v3.fal.media/files/${i}.png`, width: 1024, height: 1024 })) } } });
const meterQuote = async (endpoint, input, unit, unitPrice) => {
  const ask = async () => ({ structuredContent: { prices: [{ endpoint_id: endpoint, unit_price: unitPrice, unit, currency: "USD" }] } });
  return falMeter().quote("run_model", { endpoint_id: endpoint, input }, ask, new AbortController().signal);
};

test("Qwen Image Layered is held at its num_layers images, 4 by default", async () => {
  const price = { unit: "images", unitPrice: 0.05 };
  const byDefault = await falQuote(QWEN, { image_url: IMAGE }, price);
  assert.equal(byDefault.units, 4, JSON.stringify(byDefault));
  assert.ok(near(byDefault.usd, 0.2));
  assert.match(byDefault.words, /num_layers 4, its default/);
  assert.equal((await falQuote(QWEN, { image_url: IMAGE, num_layers: 10 }, price)).units, 10);
  assert.match((await falQuote(QWEN, { image_url: IMAGE, num_layers: 11 }, price)).unpriceable ?? "", /num_layers/);
  const lora = await falQuote(`${QWEN}/lora`, { image_url: IMAGE }, { unit: "images", unitPrice: 0.06 });
  assert.ok(near(lora.usd, 0.24), JSON.stringify(lora));
});

test("Qwen Image Layered is booked at the layers its output returns", async () => {
  const quote = await meterQuote(QWEN, { image_url: IMAGE }, "images", 0.05);
  assert.ok(near(quote.holdUsd, 0.2), JSON.stringify(quote));
  assert.ok(near(quote.chargeOf(done(3)), 0.15), `three layers returned: ${quote.chargeOf(done(3))}`);
});

test("smart-resize: each size's images at $0.15 where every size is provably under 4K, plus $0.05 a request", async () => {
  const price = { unit: "images", unitPrice: 0.15 };
  const three = { image_url: IMAGE, target_sizes: ["1024x1024", "1920x1080", "768x1344"] };
  assert.ok(near((await falQuote(RESIZE, three, price)).usd, 0.5), "3 images at $0.15 and the $0.05 fee");
  assert.ok(near((await falQuote(RESIZE, { ...three, num_images_per_size: 2 }, price)).usd, 0.95), "6 images");
  assert.ok(near((await falQuote(RESIZE, { ...three, resolution: "2K" }, price)).usd, 0.5));
});

test("smart-resize: at the 4K rate, $0.30 an image, where any size may take the 4K tier or one can't be read", async () => {
  const price = { unit: "images", unitPrice: 0.15 };
  for (const input of [
    { image_url: IMAGE, target_sizes: ["1024x1024", "3840x2160"] },
    { image_url: IMAGE, target_sizes: ["1024x1024", "1024x2049"] },
    { image_url: IMAGE, target_sizes: ["1024x1024", "1920x1080"], resolution: "4K" },
    { image_url: IMAGE, target_sizes: ["1024x1024", "wide"] },
  ]) {
    const quote = await falQuote(RESIZE, input, price);
    assert.ok(near(quote.usd, 0.65), `${JSON.stringify(input)}: ${JSON.stringify(quote)}`);
  }
});

test("smart-resize: a job with no sizes, too many, or a count out of range is unpriceable", async () => {
  const price = { unit: "images", unitPrice: 0.15 };
  for (const input of [{ image_url: IMAGE }, { image_url: IMAGE, target_sizes: [] }, { image_url: IMAGE, target_sizes: Array(11).fill("512x512") }, { image_url: IMAGE, target_sizes: ["512x512"], num_images_per_size: 5 }]) {
    assert.ok("unpriceable" in (await falQuote(RESIZE, input, price)), JSON.stringify(input));
  }
});

test("smart-resize is booked at its hold, whatever its output returns", async () => {
  const quote = await meterQuote(RESIZE, { image_url: IMAGE, target_sizes: ["1024x1024", "1920x1080", "768x1344"] }, "images", 0.15);
  assert.ok(near(quote.holdUsd, 0.5), JSON.stringify(quote));
  assert.ok(near(quote.chargeOf(done(1)), 0.5));
  assert.deepEqual(falPricedBy(RESIZE), { length: "the most its input lets it cost" });
});

test("Bria product shot: num_results × its placements, 10 with automatic placement", async () => {
  const price = { unit: "generations", unitPrice: 0.04 };
  const quote = async (input) => falQuote(SHOT, { image_url: IMAGE, ...input }, price);
  assert.ok(near((await quote({})).usd, 0.04), "manual placement, its default, one placement, one result");
  const automatic = await quote({ placement_type: "automatic", num_results: 2 });
  assert.equal(automatic.units, 20, JSON.stringify(automatic));
  assert.ok(near(automatic.usd, 0.8));
  assert.equal((await quote({ placement_type: "automatic" })).units, 10);
  assert.equal((await quote({ placement_type: "manual_placement", manual_placement_selection: ["upper_left", "center_vertical", "bottom_right"], num_results: 2 })).units, 6);
  assert.equal((await quote({ placement_type: "manual_placement", manual_placement_selection: "upper_left", num_results: 3 })).units, 3);
  assert.equal((await quote({ placement_type: "original", num_results: 2 })).units, 2);
  assert.equal((await quote({ placement_type: "manual_padding", padding_values: [10, 10, 10, 10] })).units, 1);
  assert.match((await quote({ placement_type: "somewhere" })).unpriceable ?? "", /placement_type/);
});
