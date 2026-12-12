// Seedream's two counts multiply: num_images generations, each returning up to max_images images (fal's OpenAPI for
// Seedream v4, v4.5 and v5 lite, read 2026-12-10: "In total, the number of images generated will be between num_images
// and max_images*num_images"); Wan 2.6 text-to-image asks for its images in max_images alone. fal bills each image, so a
// job priced from its input is held at num_images × max_images (each at its default where it leaves it out), never at
// num_images alone; a completed job is booked, as any per-image job is, at the images its output returns.
import assert from "node:assert/strict";
import { test } from "node:test";
import { falMeter, falQuote, falTable } from "../dist/fal-price.js";

const V4 = "fal-ai/bytedance/seedream/v4/text-to-image";
/** Every endpoint whose OpenAPI takes max_images as images per generation (read 2026-12-10), with its most. */
const PER_GENERATION = [
  ["fal-ai/bytedance/seedream/v4/text-to-image", 6],
  ["fal-ai/bytedance/seedream/v4/edit", 6],
  ["fal-ai/bytedance/seedream/v4.5/text-to-image", 6],
  ["fal-ai/bytedance/seedream/v4.5/edit", 6],
  ["bytedance/seedream/v5/lite/text-to-image", 15],
  ["bytedance/seedream/v5/lite/edit", 15],
  ["wan/v2.6/text-to-image", 5],
];
const PER_IMAGE = { unit: "images", unitPrice: 0.03 };
const near = (a, b) => typeof a === "number" && Math.abs(a - b) < 1e-9;

test("a job is held at num_images × max_images, never at num_images alone", async () => {
  const one = await falQuote(V4, { prompt: "a fox", num_images: 1, max_images: 6 }, PER_IMAGE);
  assert.equal(one.units, 6, JSON.stringify(one));
  assert.ok(near(one.usd, 0.18), JSON.stringify(one));
  assert.match(one.words, /max_images 6/);
  const both = await falQuote(V4, { prompt: "a fox", num_images: 2, max_images: 3 }, PER_IMAGE);
  assert.equal(both.units, 6, JSON.stringify(both));
  // max_images left out is its default, 1; num_images left out is 1.
  assert.equal((await falQuote(V4, { prompt: "a fox", num_images: 4 }, PER_IMAGE)).units, 4);
  assert.equal((await falQuote(V4, { prompt: "a fox", max_images: 5 }, PER_IMAGE)).units, 5);
  assert.equal((await falQuote(V4, { prompt: "a fox" }, PER_IMAGE)).units, 1);
  // Wan 2.6 text-to-image takes max_images alone: five images, never one.
  assert.equal((await falQuote("wan/v2.6/text-to-image", { prompt: "a fox", max_images: 5 }, PER_IMAGE)).units, 5);
});

test("per megapixel too: num_images × max_images images at the size named", async () => {
  const quote = await falQuote(V4, { prompt: "a fox", image_size: "square_hd", num_images: 2, max_images: 3 }, { unit: "megapixels", unitPrice: 0.01 });
  assert.equal(quote.units, 6, JSON.stringify(quote));
});

test("each endpoint that takes max_images per generation multiplies it, up to its schema's most", async () => {
  for (const [endpoint, most] of PER_GENERATION) {
    const quote = await falQuote(endpoint, { prompt: "a fox", num_images: 2, max_images: most }, PER_IMAGE);
    assert.equal(quote.units, 2 * most, `${endpoint}: ${JSON.stringify(quote)}`);
    const over = await falQuote(endpoint, { prompt: "a fox", max_images: most + 1 }, PER_IMAGE);
    assert.match(over.unpriceable ?? "", /max_images/, `${endpoint} past its most: ${JSON.stringify(over)}`);
  }
});

test("a max_images that is not a whole number in range leaves the job unpriceable", async () => {
  for (const max_images of [0, 7, 2.5, "3"]) {
    const quote = await falQuote(V4, { prompt: "a fox", max_images }, PER_IMAGE);
    assert.match(quote.unpriceable ?? "", /max_images/, `${JSON.stringify(max_images)}: ${JSON.stringify(quote)}`);
  }
});

test("a completed job is booked at the images its output returns, as before", async () => {
  const ask = async () => ({ structuredContent: { prices: [{ endpoint_id: V4, unit_price: 0.03, unit: "images", currency: "USD" }] } });
  const quote = await falMeter().quote("run_model", { endpoint_id: V4, input: { prompt: "a fox", num_images: 1, max_images: 6 } }, ask, new AbortController().signal);
  assert.ok(near(quote.holdUsd, 0.18), JSON.stringify(quote));
  const images = (n) => Array.from({ length: n }, (_, i) => ({ url: `https://v3.fal.media/files/${i}.png`, width: 1024, height: 1024 }));
  const done = (n) => ({ structuredContent: { request_id: "r-1", status: "completed", result: { images: images(n) } } });
  assert.ok(near(quote.chargeOf(done(2)), 0.06), `two images returned: ${quote.chargeOf(done(2))}`);
  assert.ok(near(quote.chargeOf(done(6)), 0.18), `six images returned: ${quote.chargeOf(done(6))}`);
});

test("the table the weekly check reads names each such endpoint, priced per image or megapixel", () => {
  const entries = new Map(falTable().endpoints.map((entry) => [entry.endpoint, entry]));
  for (const [endpoint] of PER_GENERATION) {
    const entry = entries.get(endpoint);
    assert.ok(entry?.named.includes("PER_GENERATION"), `${endpoint}: ${JSON.stringify(entry)}`);
    assert.deepEqual(entry.units, ["images", "megapixels"]);
  }
});
