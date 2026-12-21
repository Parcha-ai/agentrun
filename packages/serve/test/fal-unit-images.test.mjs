// Image models fal's pricing API states in its generic "units" (or, for Ideogram v4 tiling, "images" at a price its
// page's per-megapixel rates do not match). Each is held at the most its input lets it cost, from its fal model page
// and OpenAPI (read 2026-12-10), and booked at the cost its output reports where it reports one, else at its hold.
// The ones no input bounds stay refused by name. get_pricing is faked; no live fal call.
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
const A = "https://v3.fal.media/files/a.png";
const done = (result) => text({ request_id: "00000000-0000-4000-8000-0000000000c7", status: "completed", result });

/** fal's billing unit and unit price for each endpoint, as its model page states them (2026-12-10). */
const PRICE = {
  "ideogram/v4/tiling": { unit: "images", unitPrice: 0.04 },
  "ideogram/v4/tiling/lora": { unit: "images", unitPrice: 0.045 },
  "google/nano-banana-lite": { unit: "units", unitPrice: 1 },
  "google/nano-banana-lite/edit": { unit: "units", unitPrice: 1 },
  "google/nano-banana-3/segment": { unit: "units", unitPrice: 1 },
  "fal-ai/moondream3-preview/segment": { unit: "units", unitPrice: 1 },
  ...Object.fromEntries(["flare", "sunburst"].map((tier) => [`openai/gpt-image-2.5/${tier}/text-to-image`, { unit: "units", unitPrice: 1 }])),
  "openai/gpt-image-2.6/sunburst/text-to-image": { unit: "units", unitPrice: 1 },
  "microsoft/mai-image-2.7/text-to-image": { unit: "units", unitPrice: 1 },
  "microsoft/mai-image-2.7/flash/text-to-image": { unit: "units", unitPrice: 1 },
  "bria/upscale/image/exact": { unit: "units", unitPrice: 0.08 },
  "kandinsky/image-sr/v2": { unit: "units", unitPrice: 0.001 },
};
/** Two priced from their rate tables (fal-rate-tables.ts), each in "units" its table states at $1. */
const TABLED = { "alibaba/qwen-image-3/edit": { unit: "units", unitPrice: 1 }, "bytedance/seedream/v5.5/layerize": { unit: "units", unitPrice: 1 } };

// GPT Image 2.5: the page's prompt text at $5 per 1M tokens, held at one token per UTF-8 byte (a token is at least one
// byte) plus 100, and its total "rounded up to the closest hundredth of a cent": $0.0001 more.
const gptText = (bytes) => (bytes + 100) * 5e-6 + 0.0001;
// MAI Image 2.7: 4,096 image tokens (the most pixels it makes, 4,194,304, at the page's 1,024 tokens a 1024 x 1024
// image), its prompt as GPT's, at $34 and $5 per 1M (Flash: $10 and $1.75), and $0.0001 for its rounding.
const mai = (image, text, bytes) => 4096 * image * 1e-6 + (bytes + 100) * text * 1e-6 + 0.0001;
// Nano Banana Lite (Gemini 3.1 Flash Lite Image): $0.3125 input, $1.875 output text, $37.50 output image per 1M; a 1K
// image is 1,120 tokens, the output limit 4,096 and the input limit 65,536 (Google's model page).
const lite = ({ image, thinking, input }) => Math.ceil(Math.round((image * 37.5 + thinking * 1.875 + input * 0.3125) * 1e3) / 1e3) / 1e6;
const LITE_ONE = lite({ image: 1120, thinking: 4096 - 1120, input: 4000 + 5 }); // prompt "a fox": 5 bytes, at most 5 tokens
const LITE_IMAGES = Math.ceil(Math.round((65536 - 4005) * 0.3125 * 1e3) / 1e3) / 1e6; // its input images fill the rest of the input limit

// [endpoint, input, USD]: each worked out by hand from the model page.
const priced = [
  // Ideogram v4 tiling: $0.03 / $0.06 / $0.10 per megapixel (TURBO / BALANCED / QUALITY); its LoRA $0.03375 / $0.0675 /
  // $0.1125. A preset (square_hd, its default) is held at 4 megapixels, as v4's; fal's pricing API bills it per image at
  // $0.04 ($0.045), so an image is never held under that.
  ["ideogram/v4/tiling", { expansion_model: "None", prompt: "a fox" }, 0.24],
  ["ideogram/v4/tiling", { expansion_model: "None", prompt: "a fox", rendering_speed: "QUALITY", image_size: { width: 2048, height: 2048 }, num_images: 2 }, 0.8],
  ["ideogram/v4/tiling", { expansion_model: "None", prompt: "a fox", rendering_speed: "TURBO", image_size: { width: 512, height: 512 } }, 0.04],
  ["ideogram/v4/tiling", { expansion_model: "None", prompt: "a fox", image_url: A, mask_url: A, image_size: { width: 1024, height: 1024 } }, 0.06],
  ["ideogram/v4/tiling/lora", { expansion_model: "None", prompt: "a fox" }, 0.27],
  ["ideogram/v4/tiling/lora", { expansion_model: "None", prompt: "a fox", rendering_speed: "TURBO", image_size: { width: 1024, height: 1024 } }, 0.045],
  ["ideogram/v4/tiling/lora", { expansion_model: "None", prompt: "a fox", rendering_speed: "QUALITY", image_size: { width: 2048, height: 2048 } }, 0.45],
  // Nano Banana Lite: one 1K image's tokens, the rest of the output limit as text and thinking, and its input.
  ["google/nano-banana-lite", { prompt: "a fox" }, LITE_ONE],
  ["google/nano-banana-lite", { prompt: "a fox", num_images: 4, thinking_level: "high", aspect_ratio: "8:1" }, usd(LITE_ONE * 4)],
  // The edit's input images are held at the rest of the input limit, each round (num_images rounds).
  ["google/nano-banana-lite/edit", { prompt: "a fox", image_urls: [A, A] }, usd(LITE_ONE + LITE_IMAGES)],
  ["google/nano-banana-lite/edit", { prompt: "a fox", image_urls: [A], num_images: 2 }, usd((LITE_ONE + LITE_IMAGES) * 2)],
  ["google/nano-banana-lite/edit", { prompt: "a fox" }, LITE_ONE],
  // Nano Banana 3 segment naming no objects: the cutouts it finds, in one request, held at its whole output limit
  // (65,536 tokens) at the output image rate, $35.294 per 1M, and its input: the prompt's 15 bytes (at most 15 tokens)
  // on 4,000, and its image at 2,240, at $1.764.
  ["google/nano-banana-3/segment", { image_url: A, prompt: "cut out the cat" }, Math.ceil(Math.round((65536 * 35.294 + (4015 + 2240) * 1.764) * 1e3) / 1e3) / 1e6],
  // Moondream 3: $0.40 per 1M input tokens and $3.50 per 1M output, its input and output within its 32K context.
  ["fal-ai/moondream3-preview/segment", { image_url: A, object: "mango" }, 0.114688],
  // GPT Image 2.5 text to image: the page's table, its row for the size and quality (high by default, landscape_4_3:
  // 1024x768), times num_images, plus its prompt.
  ["openai/gpt-image-2.5/flare/text-to-image", { prompt: "a fox" }, usd(0.03612 + gptText(5))],
  ["openai/gpt-image-2.5/sunburst/text-to-image", { prompt: "a fox" }, usd(0.03612 + gptText(5))],
  // "auto" quality "can reach the max column".
  ["openai/gpt-image-2.5/flare/text-to-image", { prompt: "a fox", quality: "auto", image_size: "square_hd", num_images: 2 }, usd(0.21072 * 2 + gptText(5))],
  // 1920x1080 is generated as 1920x1072, a row of its own.
  ["openai/gpt-image-2.5/flare/text-to-image", { prompt: "a fox", quality: "low", image_size: { width: 1920, height: 1080 } }, usd(0.00441 + gptText(5))],
  ["openai/gpt-image-2.5/flare/text-to-image", { prompt: "a fox", quality: "xhigh", image_size: { width: 3840, height: 2160 } }, usd(0.1779 + gptText(5))],
  // A size the table does not name, or one the model picks: held at 2880x2880, the largest square it makes and the
  // dearest row (GPT Image 2.6's page; 2.5's tokens are the same at high and above, and fewer at low and medium).
  ["openai/gpt-image-2.5/flare/text-to-image", { prompt: "a fox", quality: "medium", image_size: { width: 2048, height: 2048 } }, usd(0.14682 + gptText(5))],
  ["openai/gpt-image-2.5/sunburst/text-to-image", { prompt: "a fox", quality: "max", image_size: "auto" }, usd(0.71157 + gptText(5))],
  ["openai/gpt-image-2.5/flare/text-to-image", { prompt: "a fox", image_size: "portrait_4_3" }, usd(0.1779 + gptText(5))],
  // A prompt is held at its UTF-8 bytes: "日本の狐" is 12.
  ["openai/gpt-image-2.5/flare/text-to-image", { prompt: "日本の狐" }, usd(0.03612 + gptText(12))],
  // GPT Image 2.6 Sunburst text to image: 2.5's table (2.6's image tokens at high and above), its prompt, and 500
  // reasoning tokens at $10 per 1M ($0.005), a stated allowance.
  ["openai/gpt-image-2.6/sunburst/text-to-image", { prompt: "a fox" }, usd(0.03612 + gptText(5) + 0.005)],
  ["openai/gpt-image-2.6/sunburst/text-to-image", { prompt: "a fox", quality: "xhigh", image_size: "square_hd", output_format: "webp" }, usd(0.09366 + gptText(5) + 0.005)],
  ["openai/gpt-image-2.6/sunburst/text-to-image", { prompt: "a fox", quality: "max", image_size: { width: 3840, height: 2160 }, num_images: 2, output_format: "jpeg" }, usd(2 * 0.40026 + gptText(5) + 0.005)],
  // Up to 2,048 bytes of prompt are priced.
  ["openai/gpt-image-2.5/sunburst/text-to-image", { prompt: "x".repeat(2048) }, usd(0.03612 + gptText(2048))],
  // MAI Image 2.7 text to image: one image, held at 4,096 image tokens.
  ["microsoft/mai-image-2.7/text-to-image", { prompt: "a teapot" }, usd(mai(34, 5, 8))],
  ["microsoft/mai-image-2.7/text-to-image", { prompt: "a teapot", image_size: { width: 768, height: 768 }, resolution: "2K" }, usd(mai(34, 5, 8))],
  ["microsoft/mai-image-2.7/flash/text-to-image", { prompt: "a teapot" }, usd(mai(10, 1.75, 8))],
  // Bria upscale exact: $0.08 / $0.16 / $0.24 for outputs up to 24 / 48 / 72 MP, and its output "past 70 megapixels is
  // lowered to fit": held at $0.24, whatever the input image's size.
  ["bria/upscale/image/exact", { image_url: A }, 0.24],
  ["bria/upscale/image/exact", { image_url: A, upscale_factor: 2 }, 0.24],
  // Kandinsky image-sr: $0.001 an output megapixel, its output at most 8192 a side: 64 megapixels.
  ["kandinsky/image-sr/v2", { image_url: A }, 0.064],
  // Qwen Image 3 edit: $0.04 an image at 1K, $0.075 at 2K; with no image_size the model picks a size of at most 2048 x
  // 2048: held at 2K. A width and height (512x512 to 2048x2048 in pixels) at 2K too: the page names no pixels for 1K.
  ["alibaba/qwen-image-3/edit", { prompt: "x", image_urls: [A] }, 0.075],
  ["alibaba/qwen-image-3/edit", { prompt: "x", image_urls: [A], image_size: null, num_images: 6 }, 0.45],
  ["alibaba/qwen-image-3/edit", { prompt: "x", image_urls: [A], image_size: { width: 1024, height: 1024 }, num_images: 2 }, 0.15],
  ["alibaba/qwen-image-3/edit", { prompt: "x", image_urls: [A], image_size: "square_hd" }, 0.04],
  // Seedream 5.5 layerize: $0.03 an output at 1K or 1.5K, $0.0405 at 2K; "auto" (its default) at the base image's area,
  // either: held at $0.0405; max_images outputs at most (30 by default), and $0.012 for its input.
  ["bytedance/seedream/v5.5/layerize", { image_url: A }, usd(30 * 0.0405 + 0.012)],
  ["bytedance/seedream/v5.5/layerize", { image_url: A, image_size: "auto_1K", max_images: 4 }, usd(4 * 0.03 + 0.012)],
];

for (const [endpoint, input, want] of priced) {
  test(`${endpoint} ${JSON.stringify(input).slice(0, 160)} is held at $${want}`, async () => {
    const { falQuote, falMeter } = await load();
    const price = PRICE[endpoint] ?? TABLED[endpoint];
    const quote = await falQuote(endpoint, input, price);
    assert.ok("usd" in quote, JSON.stringify(quote));
    assert.equal(usd(quote.usd), usd(want), quote.words);
    const metered = await falMeter().quote("run_model", { endpoint_id: endpoint, input }, pricing(price.unitPrice, price.unit), signal);
    assert.equal(metered.unpriceable, undefined, metered.unpriceable);
    assert.equal(metered.holdUsd, quote.usd);
  });
}

test("each is decided, listed by the most its input lets it cost or by its token usage, and named in its unit", async () => {
  const { falRateDecided, falPricedBy, BOUNDED_BY, decidedRates, falTable } = await load();
  const tokenBilled = new Set(["google/nano-banana-lite", "google/nano-banana-lite/edit", "google/nano-banana-3/segment"]);
  for (const [endpoint, price] of Object.entries(PRICE)) {
    assert.ok(falRateDecided(endpoint), endpoint);
    const entry = falTable().endpoints.find((one) => one.endpoint === endpoint);
    assert.deepEqual(entry.units, [price.unit], endpoint);
    if (tokenBilled.has(endpoint)) {
      assert.equal(falPricedBy(endpoint), "count", endpoint);
      assert.ok(decidedRates().tokenBilled.includes(endpoint), endpoint);
    } else {
      assert.deepEqual(falPricedBy(endpoint), { length: BOUNDED_BY }, endpoint);
      assert.ok(decidedRates().bounded.includes(endpoint), endpoint);
      assert.equal(entry.base, price.unitPrice, endpoint);
    }
  }
  assert.deepEqual(falTable().endpoints.find((one) => one.endpoint === "google/nano-banana-lite").tokenRates, { input: 0.3125, output: 1.875, image: 37.5 });
});

test("a tiling job is booked at the megapixels its output states, never under fal's price an image nor over its hold", async () => {
  const { falMeter } = await load();
  const metered = await falMeter().quote("run_model", { endpoint_id: "ideogram/v4/tiling", input: { expansion_model: "None", prompt: "a fox", num_images: 2 } }, pricing(0.04, "images"), signal);
  assert.equal(metered.holdUsd, 0.48);
  // Two 1024x1024 images: a megapixel each at $0.06.
  assert.equal(metered.chargeOf(done({ images: [{ url: A, width: 1024, height: 1024 }, { url: A, width: 1024, height: 1024 }] })), 0.12);
  assert.equal(metered.chargeOf(done({ images: [{ url: A }] })), 0.48);
  const turbo = await falMeter().quote("run_model", { endpoint_id: "ideogram/v4/tiling", input: { expansion_model: "None", prompt: "a fox", rendering_speed: "TURBO" } }, pricing(0.04, "images"), signal);
  assert.equal(turbo.holdUsd, 0.12);
  // One small image at TURBO: $0.03 by its megapixel, $0.04 by fal's price an image.
  assert.equal(turbo.chargeOf(done({ images: [{ url: A, width: 512, height: 512 }] })), 0.04);
});

test("a token-billed job is booked at the full cost its output reports, else at its hold", async () => {
  const { falMeter } = await load();
  for (const [endpoint, input] of [["google/nano-banana-lite", { prompt: "a fox" }], ["google/nano-banana-3/segment", { image_url: A, prompt: "the cat" }]]) {
    const metered = await falMeter().quote("run_model", { endpoint_id: endpoint, input }, pricing(1, "units"), signal);
    assert.ok(metered.holdUsd > 0.04, endpoint);
    assert.equal(metered.chargeOf(done({ images: [{ url: A }], usage: { cost: 0.0371 } })), 0.0371, endpoint);
    assert.equal(metered.chargeOf(done({ images: [{ url: A }] })), metered.holdUsd, endpoint);
    assert.equal(metered.chargeOf(done({ images: [{ url: A }], usage: { cost: 99 } })), 99, endpoint);
  }
});

test("an upscaler is booked at the size of the image its output states, up to its hold", async () => {
  const { falMeter } = await load();
  const bria = await falMeter().quote("run_model", { endpoint_id: "bria/upscale/image/exact", input: { image_url: A } }, pricing(0.08, "units"), signal);
  assert.equal(bria.holdUsd, 0.24);
  // 4096 x 4096 is 16.8 MP: $0.08. 6000 x 6000, 36 MP: $0.16. 8000 x 8000, 64 MP: $0.24.
  assert.equal(bria.chargeOf(done({ image: { url: A, width: 4096, height: 4096 } })), 0.08);
  assert.equal(bria.chargeOf(done({ image: { url: A, width: 6000, height: 6000 } })), 0.16);
  assert.equal(bria.chargeOf(done({ image: { url: A, width: 8000, height: 8000 } })), 0.24);
  assert.equal(bria.chargeOf(done({ image: { url: A } })), 0.24);
  const kandinsky = await falMeter().quote("run_model", { endpoint_id: "kandinsky/image-sr/v2", input: { image_url: A } }, pricing(0.001, "units"), signal);
  assert.equal(kandinsky.holdUsd, 0.064);
  // 4096 x 3000 is 11.7 megapixels of 1024 x 1024: 12.
  assert.equal(kandinsky.chargeOf(done({ image: { url: A, width: 4096, height: 3000 } })), 0.012);
  assert.equal(kandinsky.chargeOf(done({ image: { url: A } })), 0.064);
});

test("a layerize job is booked at the images its output returns, at the rate it was held at", async () => {
  const { falMeter } = await load();
  const metered = await falMeter().quote("run_model", { endpoint_id: "bytedance/seedream/v5.5/layerize", input: { image_url: A } }, pricing(0.03, "units"), signal);
  assert.equal(metered.holdUsd, 1.227);
  // A base image and 4 layers, at the $0.0405 held for "auto", and $0.012.
  assert.equal(metered.chargeOf(done({ images: Array(5).fill({ url: A }), layers: [] })), usd(5 * 0.0405 + 0.012));
  assert.equal(metered.chargeOf(done({ layers: [] })), 1.227);
  assert.equal(metered.chargeOf(done({ images: Array(40).fill({ url: A }) })), 1.227, "never over its hold");
});

test("a Moondream 3 segment is booked at the tokens its output reports at fal's rates, up to its hold", async () => {
  const { falMeter } = await load();
  const metered = await falMeter().quote("run_model", { endpoint_id: "fal-ai/moondream3-preview/segment", input: { image_url: A, object: "mango" } }, pricing(1, "units"), signal);
  assert.equal(metered.holdUsd, 0.114688);
  // 1,000 input tokens at $0.40 per 1M and 200 output at $3.50.
  assert.equal(metered.chargeOf(done({ path: "M0,0z", usage_info: { input_tokens: 1000, output_tokens: 200 } })), 0.0011);
  assert.equal(metered.chargeOf(done({ path: "M0,0z" })), 0.114688);
  assert.equal(metered.chargeOf(done({ path: "M0,0z", usage_info: { input_tokens: 1e6, output_tokens: 1e6 } })), 0.114688);
});

const refused = [
  ["ideogram/v4/tiling", { prompt: "a fox", rendering_speed: "ULTRA" }, /rendering_speed "ULTRA"/],
  ["ideogram/v4/tiling", { prompt: "a fox", num_images: 5 }, /num_images 5/],
  ["google/nano-banana-lite", { prompt: "a fox", thinking_level: "medium" }, /thinking_level "medium"/],
  ["google/nano-banana-lite", { prompt: "a fox", limit_generations: false }, /limit_generations false/],
  ["google/nano-banana-lite/edit", { prompt: "a fox", image_urls: "https://v3.fal.media/files/a.png" }, /image_urls/],
  ["openai/gpt-image-2.5/flare/text-to-image", { prompt: "a fox", quality: "ultra" }, /quality "ultra"/],
  ["openai/gpt-image-2.5/flare/text-to-image", { prompt: "a fox", num_images: 11 }, /num_images 11/],
  ["openai/gpt-image-2.5/flare/text-to-image", { prompt: "a fox", image_size: { width: 0, height: 1024 } }, /image_size/],
  ["openai/gpt-image-2.5/flare/text-to-image", { prompt: 7 }, /prompt/],
  ["microsoft/mai-image-2.7/text-to-image", { prompt: "a teapot", resolution: "4K" }, /resolution "4K"/],
];
for (const [endpoint, input, why] of refused) {
  test(`${endpoint} ${JSON.stringify(input).slice(0, 120)} is refused unsent`, async () => {
    const { falQuote } = await load();
    const quote = await falQuote(endpoint, input, PRICE[endpoint]);
    assert.ok("unpriceable" in quote, JSON.stringify(quote));
    assert.match(quote.unpriceable, why);
  });
}

test("a bound decided in one unit refuses a get_pricing answer in another", async () => {
  const { falQuote } = await load();
  assert.match((await falQuote("ideogram/v4/tiling", { prompt: "a fox" }, { unit: "units", unitPrice: 0.04 })).unpriceable, /decided per image/);
  assert.match((await falQuote("openai/gpt-image-2.5/flare/text-to-image", { prompt: "a fox" }, { unit: "images", unitPrice: 0.04 })).unpriceable, /decided per unit/);
});

// No input bounds what these bill, so no hold is known to cover it: each refused by name (NO_BOUND), never held at a
// guess.
const unbounded = [
  // Reasoning billed as text output ($10 per 1M), which nothing caps: 2.0's page says it thinks "for variable amounts
  // of time", 2.6's bills "reported text output, including reasoning".
  ["openai/gpt-image-2", /reasoning/],
  ["openai/gpt-image-2/edit", /reasoning/],
  // Sunburst's text to image is priced at a stated reasoning allowance; Flare's, and both edits, are not.
  ...[["flare", "text-to-image"], ["flare", "edit"], ["sunburst", "edit"]].map(([tier, path]) => [`openai/gpt-image-2.6/${tier}/${path}`, /reasoning/]),
  // GPT Image 2.5's edits need reference images (image_urls), each billed by its image input tokens: neither fal's
  // pages nor OpenAI's image docs state how an input image is resized or how many tokens it takes at its largest.
  ...["flare", "sunburst"].map((tier) => [`openai/gpt-image-2.5/${tier}/edit`, /reference image/]),
  // MiniMax H3 Image: tokens an image takes are stated nowhere, and its prompt expansion's text tokens nothing caps.
  ...["text-to-image", "edit", "highspeed/text-to-image", "highspeed/edit"].map((path) => [`minimax/h3-image/${path}`, /image tokens/]),
  // Topaz's image models bill their output's megapixels, its input image's size (times upscale_factor), which nothing
  // caps; transparent's cap would book $3.44 on every job, as its output states no size.
  ...["adjust/image", "denoise/image", "restore/image", "sharpen/image", "upscale/image/creative", "upscale/image/generative", "upscale/image/precision"].map((path) => [`topaz/${path}`, /input image's size/]),
  ["topaz/upscale/image/transparent", /\$3\.44/],
  // MAI Image 2.7's edits bill their input images' tokens, of images of any size.
  ["microsoft/mai-image-2.7/edit", /input images/],
  ["microsoft/mai-image-2.7/flash/edit", /input images/],
];
test("the models no input bounds are refused by name, decided as unpriceable and in no other table", async () => {
  const { falQuote, falRateDecided, falPricedBy, falTable } = await load();
  for (const [endpoint, why] of unbounded) {
    const quote = await falQuote(endpoint, { prompt: "a fox", image_urls: [A] }, { unit: "units", unitPrice: endpoint.startsWith("minimax") ? 0.001 : 1 });
    assert.ok("unpriceable" in quote, endpoint);
    assert.match(quote.unpriceable, why, endpoint);
    assert.equal(falRateDecided(endpoint), false, endpoint);
    assert.equal(falPricedBy(endpoint), undefined, endpoint);
    assert.deepEqual(falTable().endpoints.find((one) => one.endpoint === endpoint).named, ["NO_BOUND"], endpoint);
  }
});

test("a Nano Banana Lite prompt is held at a token per UTF-8 byte, up to the model's input limit: a CJK prompt is never under", async () => {
  const { unitsBefore } = await load();
  // 1,000 CJK characters are 3,000 bytes: held at 3,000 tokens, where one token per 2 characters held 500.
  const cjk = unitsBefore("google/nano-banana-lite", "units", { prompt: "猫".repeat(1_000) });
  assert.equal(cjk.units, lite({ image: 1120, thinking: 4096 - 1120, input: 4000 + 3_000 }));
  // 30,000 of them are 90,000 bytes, past the 65,536 input tokens one request takes: held at that limit.
  const huge = unitsBefore("google/nano-banana-lite", "units", { prompt: "猫".repeat(30_000) });
  assert.equal(huge.units, lite({ image: 1120, thinking: 4096 - 1120, input: 65536 }));
  const edit = unitsBefore("google/nano-banana-lite/edit", "units", { prompt: "猫".repeat(1_000) });
  assert.equal(edit.units, cjk.units);
});

// GPT Image 2.6 Sunburst's output reports no usage, so a job is booked at its quote: the quote is the price. At the default
// (high, landscape_4_3, one image), 41 jobs billed fal at most $0.0363 and $0.0323 on average: the quote sits just above
// the most seen, at the 1024x768 row's $0.03612 plus its prompt and its 500 reasoning tokens, never a multiple of it.
test("GPT Image 2.6 Sunburst is booked at its quote, which sits just above what fal billed its jobs", async () => {
  const { falMeter } = await load();
  const prompt = "a red windmill at dusk, oil painting";
  assert.equal(Buffer.byteLength(prompt), 36);
  const metered = await falMeter().quote("run_model", { endpoint_id: "openai/gpt-image-2.6/sunburst/text-to-image", input: { prompt } }, pricing(1, "units"), signal);
  const quote = metered.holdUsd;
  // The 1024x768 row, 136 prompt tokens, 500 reasoning tokens and the rounding: $0.0419.
  assert.equal(usd(quote), usd(0.03612 + gptText(36) + 0.005));
  assert.ok(quote >= 0.0363, `at least the most a job billed: ${quote}`);
  assert.ok(quote <= 0.0323 * 1.35, `at most 1.35x the mean a job billed: ${quote}`);
  assert.equal(metered.chargeOf(done({ images: [{ url: A }] })), quote, "no usage reported: booked at its quote");
});

// Its tiers no read prices are left unpriced, by name, since its quote is its bill: low and medium quality (2.6's image
// tokens there are more than 2.5's table, by an amount not read), "auto" quality and size and a size the table does not
// name (a worst case, up to five times the cost), and gif and svg output (frames, and another model writing the svg). An
// unpriced job is sent and absorbed as before, never booked at a worst case.
test("GPT Image 2.6 Sunburst is left unpriced by name where its table names no price", async () => {
  const { falQuote } = await load();
  const at = (input) => falQuote("openai/gpt-image-2.6/sunburst/text-to-image", { prompt: "a fox", ...input }, { unit: "units", unitPrice: 1 });
  for (const quality of ["low", "medium", "auto"]) assert.match((await at({ quality })).unpriceable, /only high, xhigh and max/, quality);
  for (const image_size of ["auto", "portrait_4_3", "square", { width: 1536, height: 1536 }]) assert.match((await at({ image_size })).unpriceable, /a size its table names/, JSON.stringify(image_size));
  for (const output_format of ["gif", "svg"]) assert.match((await at({ output_format })).unpriceable, /png, jpeg and webp/, output_format);
  assert.ok("usd" in (await at({ output_format: "png", quality: "max", image_size: "landscape_4_3" })));
  // A prompt is held at a token a byte: at most 2,048 bytes priced, a longer one left unpriced.
  assert.equal(usd((await at({ prompt: "x".repeat(2048) })).usd), usd(0.03612 + gptText(2048) + 0.005));
  assert.match((await at({ prompt: "x".repeat(2049) })).unpriceable, /at most 2048 bytes/);
  // Only a size the table names exactly, or 1920x1080 (generated as 1920x1072): no other size is rounded onto a row.
  assert.equal(usd((await at({ image_size: { width: 1920, height: 1080 } })).usd), usd(0.03945 + gptText(5) + 0.005));
  assert.equal(usd((await at({ image_size: { width: 2560, height: 1440 } })).usd), usd(0.05529 + gptText(5) + 0.005));
  for (const image_size of [{ width: 2575, height: 1455 }, { width: 1928, height: 1080 }, { width: 1024, height: 770 }]) {
    assert.match((await at({ image_size })).unpriceable, /a size its table names/, JSON.stringify(image_size));
  }
});

// GPT Image 2.5's output reports no usage, so a job is booked at its quote, and its prompt is held at a token a byte:
// English runs about 4 bytes a token, so a long prompt would bill up to 2.65 times its cost. A prompt over 2,048 bytes
// is left unpriced by name (sent and absorbed), never booked at that quote.
test("GPT Image 2.5 text to image leaves a prompt over 2,048 bytes unpriced, by name", async () => {
  const { falQuote } = await load();
  for (const tier of ["flare", "sunburst"]) {
    const endpoint = `openai/gpt-image-2.5/${tier}/text-to-image`;
    assert.ok("usd" in (await falQuote(endpoint, { prompt: "x".repeat(2048) }, PRICE[endpoint])), tier);
    assert.match((await falQuote(endpoint, { prompt: "x".repeat(2049) }, PRICE[endpoint])).unpriceable, /at most 2048 bytes/, tier);
    // Bytes, not characters: 683 three-byte characters are 2,049 bytes.
    assert.match((await falQuote(endpoint, { prompt: "狐".repeat(683) }, PRICE[endpoint])).unpriceable, /at most 2048 bytes/, tier);
  }
});
