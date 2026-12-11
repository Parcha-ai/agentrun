// Ideogram v4, v4.5 and v4.6 on fal, which fal's pricing API states in bare "units" (fal's model pages, read
// 2026-12-10: $0.01 a unit for v4 and its image-to-image, $0.007 for fast, $0.005 for instant, $0.015 for both LoRAs,
// $0.001 for v4.5, v4.6 and their edits). Each job is held at the price its model page states for its settings:
// v4 per megapixel at its rendering speed, v4.5 per image at its quality, v4.6 per image at its quality and size (2K or
// below, or above). A size the job leaves to the model is held at the most it can be. get_pricing is faked; no live fal
// call.
import assert from "node:assert/strict";
import { test } from "node:test";

const load = () => import("../dist/fal-price.js");
const text = (body) => ({ content: [{ type: "text", text: JSON.stringify(body) }] });
const signal = new AbortController().signal;
const pricing = (unitPrice, unit) => async (tool, args) => {
  assert.equal(tool, "get_pricing");
  return { structuredContent: { prices: [{ endpoint_id: args.endpoint_id, unit, unit_price: unitPrice, currency: "USD" }] } };
};
const usd = (n) => Math.round(n * 1e6) / 1e6;
const IMG = "https://v3.fal.media/files/a.png";

/** fal's unit price for each endpoint, as its model page's billing states it (2026-12-10). */
const UNIT_PRICE = {
  "ideogram/v4": 0.01,
  "ideogram/v4/fast": 0.007,
  "ideogram/v4/instant": 0.005,
  "ideogram/v4/lora": 0.015,
  "ideogram/v4/image-to-image": 0.01,
  "ideogram/v4/image-to-image/lora": 0.015,
  "ideogram/v4.5": 0.001,
  "ideogram/v4.5/edit": 0.001,
  "ideogram/v4.6": 0.001,
  "ideogram/v4.6/edit": 0.001,
};
const ENDPOINTS = Object.keys(UNIT_PRICE);

// [endpoint, input, USD]: each worked out by hand from the model page's price sentence.
const priced = [
  // v4: $0.0075 / $0.015 / $0.025 per megapixel (TURBO / BALANCED / QUALITY). A preset (square_hd, its default) renders
  // at pixels neither its page nor its OpenAPI states: held at 4 megapixels an image (2048 x 2048).
  ["ideogram/v4", { expansion_model: "None", prompt: "a fox" }, 0.06],
  ["ideogram/v4", { expansion_model: "None", prompt: "a fox", rendering_speed: "TURBO", image_size: "landscape_16_9" }, 0.03],
  // The page's example: a 2048 x 2048 image is 4 megapixels, $0.10 at QUALITY; two of them $0.20.
  ["ideogram/v4", { expansion_model: "None", prompt: "a fox", rendering_speed: "QUALITY", image_size: { width: 2048, height: 2048 }, num_images: 2 }, 0.2],
  // A megapixel begun is billed whole: 1536x896 is 1.3 of them, so 2.
  ["ideogram/v4", { expansion_model: "None", prompt: "a fox", image_size: { width: 1536, height: 896 }, acceleration: "high" }, 0.03],
  ["ideogram/v4", { expansion_model: "None", prompt: "a fox", num_images: 4, image_size: "portrait_4_3" }, 0.24],
  // fast: $0.00525 / $0.0105 / $0.0175 per megapixel; the page's example, 2048 x 2048 at QUALITY, $0.07.
  ["ideogram/v4/fast", { expansion_model: "None", prompt: "a fox", rendering_speed: "QUALITY", image_size: { width: 2048, height: 2048 } }, 0.07],
  ["ideogram/v4/fast", { expansion_model: "None", prompt: "a fox" }, 0.042],
  // instant: one rate, $0.0075 per megapixel; the page's example, 2048 x 2048, $0.03.
  ["ideogram/v4/instant", { expansion_model: "None", prompt: "a fox", image_size: { width: 2048, height: 2048 } }, 0.03],
  ["ideogram/v4/instant", { expansion_model: "None", prompt: "a fox", num_images: 3 }, 0.09],
  // lora: $0.01125 / $0.0225 / $0.0375 per megapixel; the page's examples at 2048 x 2048: $0.045, $0.09, $0.15.
  ["ideogram/v4/lora", { expansion_model: "None", prompt: "a fox", rendering_speed: "TURBO", image_size: { width: 2048, height: 2048 }, loras: [{ path: "https://x.example/l.safetensors" }] }, 0.045],
  ["ideogram/v4/lora", { expansion_model: "None", prompt: "a fox", image_size: { width: 2048, height: 2048 } }, 0.09],
  ["ideogram/v4/lora", { expansion_model: "None", prompt: "a fox", rendering_speed: "QUALITY", image_size: { width: 2048, height: 2048 } }, 0.15],
  // image-to-image: v4's rates; its LoRA, the LoRA's. A preset is held at 4 megapixels an image; a width and height exactly.
  ["ideogram/v4/image-to-image", { expansion_model: "None", prompt: "a fox", image_url: IMG, image_size: "square_hd", rendering_speed: "QUALITY" }, 0.1],
  ["ideogram/v4/image-to-image/lora", { expansion_model: "None", prompt: "a fox", image_url: IMG, image_size: "square_hd", num_images: 2 }, 0.18],
  ["ideogram/v4/image-to-image", { expansion_model: "None", prompt: "a fox", image_url: IMG, image_size: { width: 1024, height: 1024 } }, 0.015],
  // "auto" (its default) matches the input image, up to 8192 px a side: held at 8192 x 8192, 64 megapixels.
  ["ideogram/v4/image-to-image", { expansion_model: "None", prompt: "a fox", image_url: IMG }, 0.96],
  ["ideogram/v4/image-to-image/lora", { expansion_model: "None", prompt: "a fox", image_url: IMG, image_size: "auto", rendering_speed: "QUALITY", num_images: 4 }, 9.6],
  // v4.5: $0.03 / $0.06 / $0.10 an image at low / medium (its default) / high; the size does not change it.
  ["ideogram/v4.5", { prompt: "a fox" }, 0.06],
  ["ideogram/v4.5", { prompt: "a fox", quality: "low", image_size: { width: 2048, height: 2048 } }, 0.03],
  ["ideogram/v4.5", { prompt: "a fox", quality: "high", num_images: 8 }, 0.8],
  // v4.5 edit: $0.008 / $0.03 / $0.06 / $0.22 at very_low / low / medium / high.
  ["ideogram/v4.5/edit", { prompt: "a fox", image_url: IMG }, 0.06],
  ["ideogram/v4.5/edit", { prompt: "a fox", image_url: IMG, quality: "very_low" }, 0.008],
  ["ideogram/v4.5/edit", { prompt: "a fox", image_url: IMG, quality: "high", edit_precision: "high", num_images: 2 }, 0.44],
  // v4.6: at 2K or below (up to 4,194,304 pixels) $0.008 / $0.03 / $0.06 / $0.10; above, $0.06 / $0.12 / $0.20.
  ["ideogram/v4.6", { prompt: "a fox", image_size: "square_hd" }, 0.06],
  // The page's example: two medium 2K images, $0.12.
  ["ideogram/v4.6", { prompt: "a fox", image_size: { width: 2048, height: 2048 }, num_images: 2 }, 0.12],
  ["ideogram/v4.6", { prompt: "a fox", image_size: { width: 2048, height: 2080 }, quality: "high" }, 0.2],
  ["ideogram/v4.6", { prompt: "a fox", image_size: "landscape_16_9", quality: "high" }, 0.1],
  // "auto" (its default) lets the model pick a size of "about 2K", which bounds nothing: held at the above-2K rate.
  ["ideogram/v4.6", { prompt: "a fox" }, 0.12],
  // very_low renders at most 2K.
  ["ideogram/v4.6", { prompt: "a fox", quality: "very_low", num_images: 8 }, 0.064],
  // v4.6 edit: at 2K or below $0.008 / $0.03 / $0.06 / $0.22; above, $0.06 / $0.20 / $0.60.
  ["ideogram/v4.6/edit", { prompt: "a fox", image_url: IMG, image_size: "square_hd", quality: "high" }, 0.22],
  ["ideogram/v4.6/edit", { prompt: "a fox", image_url: IMG, image_size: { width: 4096, height: 2048 }, quality: "low" }, 0.06],
  // "auto" (its default) keeps the source's geometry, any size: held above 2K.
  ["ideogram/v4.6/edit", { prompt: "a fox", image_url: IMG }, 0.2],
  ["ideogram/v4.6/edit", { prompt: "a fox", image_url: IMG, quality: "high", num_images: 2 }, 1.2],
  // A masked or high-precision edit takes no size of its own (only unmasked regular edits do), and a localized one keeps
  // the source's resolution: held above 2K whatever size it names.
  ["ideogram/v4.6/edit", { prompt: "a fox", image_url: IMG, image_size: "square_hd", mask_url: IMG, quality: "high" }, 0.6],
  ["ideogram/v4.6/edit", { prompt: "a fox", image_url: IMG, image_size: "square_hd", edit_precision: "high" }, 0.2],
  ["ideogram/v4.6/edit", { prompt: "a fox", image_url: IMG, quality: "very_low" }, 0.008],
];

for (const [endpoint, input, want] of priced) {
  test(`${endpoint} ${JSON.stringify(input)} is held at $${want}`, async () => {
    const { falQuote, falMeter } = await load();
    const quote = await falQuote(endpoint, input, { unit: "units", unitPrice: UNIT_PRICE[endpoint] });
    assert.ok("usd" in quote, JSON.stringify(quote));
    assert.equal(usd(quote.usd), want, quote.words);
    assert.equal(quote.unit, "units");
    const metered = await falMeter().quote("run_model", { endpoint_id: endpoint, input }, pricing(UNIT_PRICE[endpoint], "units"), signal);
    assert.equal(metered.unpriceable, undefined, metered.unpriceable);
    assert.equal(metered.holdUsd, quote.usd);
  });
}

const done = (images, usage) => text({ request_id: "00000000-0000-4000-8000-0000000000c1", status: "completed", result: { images, seed: 1, ...(usage ? { usage } : {}) } });

test("a job at a size it names is booked at its hold: the price of that size", async () => {
  const { falMeter } = await load();
  const input = { expansion_model: "None", prompt: "a fox", image_size: { width: 2048, height: 2048 }, rendering_speed: "QUALITY" };
  const metered = await falMeter().quote("run_model", { endpoint_id: "ideogram/v4", input }, pricing(0.01, "units"), signal);
  assert.equal(metered.holdUsd, 0.1);
  assert.equal(metered.chargeOf(done([{ url: IMG, width: 1024, height: 1024 }])), 0.1, "the size it named, not a smaller one its output states");
  assert.equal(metered.chargeOf(done([{ url: IMG }])), 0.1);
});

test("a v4 job at a preset is held at 4 megapixels an image and booked at the megapixels its output states, up to its hold", async () => {
  const { falMeter } = await load();
  for (const [endpoint, input, unitPrice, hold, at2048, at1024] of [
    ["ideogram/v4", { expansion_model: "None", prompt: "a fox", image_size: "square_hd" }, 0.01, 0.06, 0.06, 0.015],
    ["ideogram/v4", { expansion_model: "None", prompt: "a fox" }, 0.01, 0.06, 0.06, 0.015],
    ["ideogram/v4/fast", { expansion_model: "None", prompt: "a fox", image_size: "landscape_4_3", rendering_speed: "QUALITY" }, 0.007, 0.07, 0.07, 0.0175],
    ["ideogram/v4/instant", { expansion_model: "None", prompt: "a fox" }, 0.005, 0.03, 0.03, 0.0075],
    ["ideogram/v4/lora", { expansion_model: "None", prompt: "a fox", image_size: "portrait_16_9" }, 0.015, 0.09, 0.09, 0.0225],
    ["ideogram/v4/image-to-image", { expansion_model: "None", prompt: "a fox", image_url: IMG, image_size: "square" }, 0.01, 0.06, 0.06, 0.015],
    ["ideogram/v4/image-to-image/lora", { expansion_model: "None", prompt: "a fox", image_url: IMG, image_size: "square_hd" }, 0.015, 0.09, 0.09, 0.0225],
  ]) {
    const metered = await falMeter().quote("run_model", { endpoint_id: endpoint, input }, pricing(unitPrice, "units"), signal);
    assert.equal(metered.holdUsd, hold, endpoint);
    // A preset rendered at 2048 x 2048 is 4 megapixels, not the 1 a 1024 x 1024 preset would be.
    assert.equal(metered.chargeOf(done([{ url: IMG, width: 2048, height: 2048 }])), at2048, endpoint);
    assert.equal(metered.chargeOf(done([{ url: IMG, width: 1024, height: 1024 }])), at1024, endpoint);
    assert.equal(metered.chargeOf(done([{ url: IMG }])), hold, `${endpoint}: no size stated, booked at its hold`);
    assert.equal(metered.chargeOf(done([{ url: IMG, width: 4096, height: 4096 }])), hold, `${endpoint}: never over its hold`);
  }
});

test("an image-to-image job at auto is held at 8192 x 8192 and booked at the megapixels its output states, up to its hold", async () => {
  const { falMeter } = await load();
  const input = { expansion_model: "None", prompt: "a fox", image_url: IMG, num_images: 2 };
  const metered = await falMeter().quote("run_model", { endpoint_id: "ideogram/v4/image-to-image", input }, pricing(0.01, "units"), signal);
  assert.equal(metered.holdUsd, 1.92);
  // 1024x1024 is one megapixel and 1536x896 two (begun megapixels are whole): 3 at $0.015.
  assert.equal(metered.chargeOf(done([{ url: IMG, width: 1024, height: 1024 }, { url: IMG, width: 1536, height: 896 }])), 0.045);
  // An image whose size it does not state: booked at the hold.
  assert.equal(metered.chargeOf(done([{ url: IMG, width: 1024, height: 1024 }, { url: IMG }])), 1.92);
  assert.equal(metered.chargeOf(done([])), 1.92);
  // Never over the hold.
  assert.equal(metered.chargeOf(done([{ url: IMG, width: 14142, height: 14142 }, { url: IMG, width: 14142, height: 14142 }])), 1.92);
  // A cost fal reports for the job comes first.
  assert.equal(metered.chargeOf(done([{ url: IMG, width: 1024, height: 1024 }], { cost: 0.02 })), 0.02);
});

test("a raised get_pricing rate raises every hold and booking; a lower one never lowers them under the model page", async () => {
  const { falQuote, falMeter } = await load();
  const input = { expansion_model: "None", prompt: "a fox", image_size: { width: 2048, height: 2048 } };
  assert.equal((await falQuote("ideogram/v4", input, { unit: "units", unitPrice: 0.02 })).usd, 0.12);
  assert.equal((await falQuote("ideogram/v4", input, { unit: "units", unitPrice: 0.005 })).usd, 0.06);
  assert.equal((await falQuote("ideogram/v4.6", { prompt: "a fox", image_size: "square_hd" }, { unit: "units", unitPrice: 0.002 })).usd, 0.12);
  const metered = await falMeter().quote("run_model", { endpoint_id: "ideogram/v4/image-to-image", input: { expansion_model: "None", prompt: "a fox", image_url: IMG } }, pricing(0.02, "units"), signal);
  assert.equal(metered.holdUsd, 1.92);
  assert.equal(metered.chargeOf(done([{ url: IMG, width: 1024, height: 1024 }])), 0.03);
});

const refused = [
  ["ideogram/v4", { prompt: "a fox", rendering_speed: "ULTRA" }, /rendering_speed "ULTRA"/],
  ["ideogram/v4", { prompt: "a fox", num_images: 5 }, /num_images 5/],
  ["ideogram/v4", { prompt: "a fox", num_images: 0 }, /num_images 0/],
  // Text to image has no "auto" size.
  ["ideogram/v4", { prompt: "a fox", image_size: "auto" }, /image_size "auto"/],
  ["ideogram/v4/fast", { prompt: "a fox", image_size: "huge" }, /image_size "huge"/],
  ["ideogram/v4", { prompt: "a fox", image_size: { width: 20000, height: 512 } }, /image_size/],
  ["ideogram/v4", { prompt: "a fox", image_size: { width: 512.5, height: 512 } }, /image_size/],
  ["ideogram/v4.5", { prompt: "a fox", quality: "very_low" }, /quality "very_low"/],
  ["ideogram/v4.5", { prompt: "a fox", num_images: 9 }, /num_images 9/],
  ["ideogram/v4.5/edit", { prompt: "a fox", image_url: IMG, quality: "ultra" }, /quality "ultra"/],
  // very_low renders at most 2K, so fal refuses a larger size; no rate is named for it.
  ["ideogram/v4.6", { prompt: "a fox", quality: "very_low", image_size: { width: 4096, height: 4096 } }, /very_low/],
  ["ideogram/v4.6/edit", { prompt: "a fox", image_url: IMG, image_size: "provider_auto" }, /image_size "provider_auto"/],
];
for (const [endpoint, input, why] of refused) {
  test(`${endpoint} ${JSON.stringify(input)} is refused unsent`, async () => {
    const { falQuote } = await load();
    const quote = await falQuote(endpoint, input, { unit: "units", unitPrice: UNIT_PRICE[endpoint] });
    assert.ok("unpriceable" in quote, JSON.stringify(quote));
    assert.match(quote.unpriceable, why);
  });
}

test("an Ideogram v4, v4.5 or v4.6 endpoint that get_pricing states in another unit is refused", async () => {
  const { falQuote } = await load();
  for (const endpoint of ENDPOINTS) {
    const quote = await falQuote(endpoint, { prompt: "a fox", image_url: IMG }, { unit: "images", unitPrice: 0.06 });
    assert.match(quote.unpriceable, /decided per units/, endpoint);
  }
});

test("each is priced at the most its input lets it cost and listed so; the rest of the families stay refused", async () => {
  const { falPricedBy, falRateDecided, BOUNDED_BY, decidedRates, falTable } = await load();
  for (const endpoint of ENDPOINTS) {
    assert.ok(falRateDecided(endpoint), endpoint);
    assert.deepEqual(falPricedBy(endpoint), { length: BOUNDED_BY }, endpoint);
    assert.ok(decidedRates().bounded.includes(endpoint), endpoint);
    const entry = falTable().endpoints.find((one) => one.endpoint === endpoint);
    assert.deepEqual(entry.units, ["units"], endpoint);
    assert.equal(entry.base, UNIT_PRICE[endpoint], endpoint);
  }
  // Tiling and its LoRA are priced too (fal-unit-images.test.mjs); the trainer and any endpoint fal adds are not.
  for (const endpoint of ["ideogram/v4/trainer", "ideogram/v4.5/new", "ideogram/v4.6/remix"]) {
    assert.equal(falRateDecided(endpoint), false, endpoint);
    assert.equal(falPricedBy(endpoint), undefined, endpoint);
  }
});

// Ideogram v4's expansion_model (its OpenAPI, read 2026-12-10): "'None' disables prompt expansion and skips its fee;
// 'Medium' is fast; 'Large' uses Ideogram's Magic Prompt", "Medium" by default. No page states that fee, so a job
// that expands its prompt (left out, "Medium" or "Large") is refused, estimate or not, and one with "None" is held at
// its per-megapixel rate alone.
const EXPANDING = [
  ["ideogram/v4", { prompt: "a fox" }, 0.01, "units"],
  ["ideogram/v4/fast", { prompt: "a fox" }, 0.007, "units"],
  ["ideogram/v4/instant", { prompt: "a fox" }, 0.005, "units"],
  ["ideogram/v4/lora", { prompt: "a fox" }, 0.015, "units"],
  ["ideogram/v4/image-to-image", { prompt: "a fox", image_url: IMG }, 0.01, "units"],
  ["ideogram/v4/image-to-image/lora", { prompt: "a fox", image_url: IMG }, 0.015, "units"],
  // Tiling and its LoRA, priced in fal's "images" (fal-unit-images.test.mjs), take the same expansion_model.
  ["ideogram/v4/tiling", { prompt: "a fox" }, 0.04, "images"],
  ["ideogram/v4/tiling/lora", { prompt: "a fox" }, 0.045, "images"],
];
test("an Ideogram v4 job that expands its prompt is refused, estimate or not, and names the fix", async () => {
  const { falQuote } = await load();
  for (const [endpoint, input, unitPrice, unit] of EXPANDING) {
    for (const expansion of [undefined, "Medium", "Large", null, "none"]) {
      const job = expansion === undefined ? input : { ...input, expansion_model: expansion };
      for (const estimate of [false, true]) {
        const quote = await falQuote(endpoint, job, { unit, unitPrice }, { estimate });
        assert.ok("unpriceable" in quote, `${endpoint} ${expansion} ${estimate}: ${JSON.stringify(quote)}`);
        assert.match(quote.unpriceable, /prompt-expansion fee whose amount fal does not state/, endpoint);
        assert.match(quote.unpriceable, /pass expansion_model "None"/, endpoint);
        assert.match(quote.unpriceable, expansion === undefined || expansion === null ? /leaves out expansion_model/ : /names expansion_model/, endpoint);
      }
    }
    const none = await falQuote(endpoint, { ...input, expansion_model: "None" }, { unit, unitPrice }, { estimate: true });
    assert.ok("usd" in none, `${endpoint}: ${JSON.stringify(none)}`);
  }
});

test("a job's own settings are refused before its expansion_model", async () => {
  const { falQuote } = await load();
  const quote = await falQuote("ideogram/v4", { prompt: "a fox", rendering_speed: "ULTRA", expansion_model: "Large" }, { unit: "units", unitPrice: 0.01 });
  assert.match(quote.unpriceable, /rendering_speed "ULTRA"/);
});

test("the meter sends no Ideogram v4 job that expands its prompt", async () => {
  const { falMeter } = await load();
  const metered = await falMeter().quote("run_model", { endpoint_id: "ideogram/v4", input: { prompt: "a fox" } }, pricing(0.01, "units"), signal);
  assert.match(metered.unpriceable, /expansion_model/);
  const none = await falMeter().quote("run_model", { endpoint_id: "ideogram/v4", input: { prompt: "a fox", expansion_model: "None" } }, pricing(0.01, "units"), signal);
  assert.equal(none.holdUsd, 0.06);
});
