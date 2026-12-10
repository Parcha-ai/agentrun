// Google's fal models: Nano Banana 2.1 (and its edit) and Nano Banana 3's svg-layering bill by their token usage at
// $1 a unit, the same per-token rates as Nano Banana 3 (each one's fal model page, read 2026-12-10), and report fal's
// list-price cost of the request in their output (usage.cost, their fal OpenAPI, read 2026-12-10). Each job is held at
// the most its input lets it use and booked at the cost fal reports, up to that hold. get_pricing is faked; no live fal
// call.
import assert from "node:assert/strict";
import { test } from "node:test";

const load = () => import("../dist/fal-price.js");
const NB21 = "google/nano-banana-2.1";
const SVG = "google/nano-banana-3/svg-layering";
const PRICE = { unit: "units", unitPrice: 1 };
const A = "https://v3.fal.media/files/a.png";
const B = "https://v3.fal.media/files/b.png";
// fal's rates, USD per token: input $1.764/M, output text and thinking $8.823/M, output images $35.294/M. An image's
// text and thinking are held at the rest of Nano Banana 2.1's output limit, 32,768 tokens, after its image tokens.
const LIMIT_21 = 32768;
const perImage = ({ image, input }) => Math.ceil(Math.round((image * 35.294 + (LIMIT_21 - image) * 8.823 + input * 1.764) * 1e3) / 1e3) / 1e6;
// An input image, held at Google's most for one (2,240 tokens), at the input rate.
const inputs = (images) => Math.ceil(Math.round(images * 2240 * 1.764 * 1e3) / 1e3) / 1e6;
// Nano Banana 2.1's edit counts every input image once per output image (each output is its own generation).
const edit = (outputs, tokens, images) => Math.round((perImage(tokens) + inputs(images)) * outputs * 1e6) / 1e6;
// svg-layering: one request, Nano Banana 3's whole output limit (65,536 tokens) at the image rate, and its input.
const svg = (input, images) => Math.ceil(Math.round((65536 * 35.294 + (input + images * 2240) * 1.764) * 1e3) / 1e3) / 1e6;

const text = (body) => ({ content: [{ type: "text", text: JSON.stringify(body) }] });
const signal = new AbortController().signal;
const pricing = (unitPrice, unit) => async (tool, args) => {
  assert.equal(tool, "get_pricing");
  return { structuredContent: { prices: [{ endpoint_id: args.endpoint_id, unit, unit_price: unitPrice, currency: "USD" }] } };
};
const done = (result) => text({ request_id: "00000000-0000-4000-8000-0000000000c1", status: "completed", result });

const tokenPriced = [
  // Nano Banana 2.1: its resolution's image tokens (1K by default; 1K, 2K or 4K), the rest of its output limit as text
  // and thinking (at any thinking level) and its input, per image, at Nano Banana 3's rates.
  [NB21, { prompt: "" }, perImage({ image: 1120, input: 4000 })],
  [NB21, { prompt: "", resolution: "2K" }, perImage({ image: 1680, input: 4000 })],
  [NB21, { prompt: "", resolution: "4K", thinking_level: "high" }, perImage({ image: 3780, input: 4000 })],
  [NB21, { prompt: "", thinking_level: "minimal", num_images: 3 }, Math.round(perImage({ image: 1120, input: 4000 }) * 3 * 1e6) / 1e6],
  [NB21, { prompt: "x".repeat(1000), system_prompt: "y".repeat(200) }, perImage({ image: 1120, input: 4600 })],
  // Its edit: each output image is its own generation, its every input image counted again for each one.
  [`${NB21}/edit`, { prompt: "", image_urls: [A, B] }, edit(1, { image: 1120, input: 4000 }, 2)],
  [`${NB21}/edit`, { prompt: "", image_urls: [A, B], num_images: 4, resolution: "4K" }, edit(4, { image: 3780, input: 4000 }, 2)],
  [`${NB21}/edit`, { prompt: "", image_urls: [A], video_url: null, pdf_url: null }, edit(1, { image: 1120, input: 4000 }, 1)],
  // svg-layering: one request whose SVG no input bounds, held at the model's whole output limit at the image rate,
  // whatever its thinking level, and its input.
  [SVG, { prompt: "a poster" }, svg(4004, 0)],
  [SVG, { prompt: "", thinking_level: "high", resolution: "8K", image_urls: [A, B] }, svg(4000, 2)],
];

test("the default holds: Nano Banana 2.1 at 1K, its edit with one input image, Nano Banana 3 at 1K", async () => {
  const { falQuote } = await load();
  assert.equal((await falQuote(NB21, { prompt: "" }, PRICE)).usd, 0.325816);
  assert.equal((await falQuote(`${NB21}/edit`, { prompt: "", image_urls: [A] }, PRICE)).usd, 0.329768);
  assert.equal((await falQuote("google/nano-banana-3", { prompt: "" }, PRICE)).usd, 0.614928);
});

test("each Nano Banana 2.1 and svg-layering job is quoted from its input at fal's token rates, in units", async () => {
  const { falQuote, falRateDecided, falPricedBy, rateOf } = await load();
  for (const [endpoint, input, usd] of tokenPriced) {
    const label = `${endpoint} ${JSON.stringify(input)}`;
    assert.equal(falRateDecided(endpoint), true, endpoint);
    assert.equal(falPricedBy(endpoint), "count", endpoint);
    assert.deepEqual(rateOf(endpoint, "units", input), { ratio: 1, perUnitUsd: 0, words: [] }, label);
    const quote = await falQuote(endpoint, input, PRICE);
    assert.ok("usd" in quote, `${label}: ${quote.unpriceable}`);
    assert.equal(quote.usd, usd, label);
    assert.equal(quote.unit, "units", label);
  }
});

test("a quote says what it holds", async () => {
  const { unitsBefore } = await load();
  const two = unitsBefore(`${NB21}/edit`, "units", { prompt: "", image_urls: [A, B], num_images: 2 });
  assert.match(two.from, /^2 images at \$[\d.]+ an image: 1120 image tokens for resolution "1K", its default/);
  assert.match(two.from, /and 2 input images at up to 2240 tokens each, for each image$/);
  const svg = unitsBefore(SVG, "units", { prompt: "" });
  assert.match(svg.from, /^1 layered SVG in one request at resolution "1K", its default, thinking_level "medium", its default: up to 65536 output tokens \(the model's output limit, at the image rate\)/);
});

test("a Nano Banana 2.1 or svg-layering job its input can't bound is refused, never guessed", async () => {
  const { falQuote } = await load();
  for (const [endpoint, input, words] of [
    [NB21, { prompt: "x", resolution: "8K" }, /names no rate for resolution "8K"/],
    [NB21, { prompt: "x", num_images: 0 }, /num_images/],
    [NB21, { prompt: "x", enable_web_search: true }, /enable_web_search true bills each search/],
    [NB21, { prompt: "x", limit_generations: false }, /limit_generations false/],
    [NB21, { prompt: "x", thinking_level: "max" }, /names no rate for thinking_level "max"/],
    [`${NB21}/edit`, { prompt: "x", image_urls: [A], video_url: "https://v3.fal.media/files/v.mp4" }, /its video_url.*can't be counted before it runs/],
    [`${NB21}/edit`, { prompt: "x", pdf_url: "https://v3.fal.media/files/d.pdf" }, /its pdf_url.*can't be counted before it runs/],
    [`${NB21}/edit`, { prompt: "x", image_urls: A }, /image_urls is not a list of URLs/],
    [SVG, { prompt: "x", resolution: "16K" }, /names no rate for resolution "16K"/],
    [SVG, { prompt: "x", image_urls: "https://v3.fal.media/files/a.png" }, /image_urls is not a list of URLs/],
  ]) {
    const quote = await falQuote(endpoint, input, PRICE);
    const label = `${endpoint} ${JSON.stringify(input)}`;
    assert.ok("unpriceable" in quote, label);
    assert.match(quote.unpriceable, /by its token usage, and this job/, label);
    assert.match(quote.unpriceable, words, label);
  }
});

test("a Nano Banana 2.1 or svg-layering job is booked at the usage.cost fal reports, up to its hold", async () => {
  const { falMeter } = await load();
  for (const [endpoint, input, result] of [
    [NB21, { prompt: "a fox" }, { images: [{ url: A }], description: "" }],
    [`${NB21}/edit`, { prompt: "a fox", image_urls: [A] }, { images: [{ url: A }], description: "" }],
    [SVG, { prompt: "a poster" }, { svg: { url: "https://v3.fal.media/files/a.svg" } }],
  ]) {
    const quote = await falMeter().quote("run_model", { endpoint_id: endpoint, input }, pricing(1, "units"), signal);
    assert.ok(quote.holdUsd > 0.05, `${endpoint} held at ${quote.holdUsd}`);
    const usage = { input_tokens: 30, output_text_tokens: 200, output_image_tokens: 1120, cost: 0.0413468 };
    assert.equal(quote.chargeOf(done({ ...result, usage })), 0.041347, `${endpoint}: fal's cost`);
    assert.equal(quote.chargeOf(done(result)), quote.holdUsd, `${endpoint}: no usage, the hold`);
    assert.equal(quote.chargeOf(done({ ...result, usage: { ...usage, cost: quote.holdUsd + 1 } })), quote.holdUsd, `${endpoint}: never over the hold`);
  }
});

test("a job that thinks far past any per-level cap, within the model's output limit, is booked at fal's cost, not under it", async () => {
  const { falMeter } = await load();
  // fal's cost of the usage it reports, at its rates (USD per million tokens).
  const cost = ({ input_tokens, output_text_tokens, output_image_tokens }) => (input_tokens * 1.764 + output_text_tokens * 8.823 + output_image_tokens * 35.294) / 1e6;
  for (const [endpoint, input, usage] of [
    // Nano Banana 2.1 at 1K and medium thinking: 28,000 text and thinking tokens, within its 32,768 output limit.
    [NB21, { prompt: "a fox" }, { input_tokens: 30, output_text_tokens: 28000, output_image_tokens: 1120 }],
    [`${NB21}/edit`, { prompt: "a fox", image_urls: [A], thinking_level: "minimal" }, { input_tokens: 1200, output_text_tokens: 31000, output_image_tokens: 1120 }],
    // Nano Banana 3 at 1K: 60,000, within its 65,536.
    ["google/nano-banana-3", { prompt: "a fox" }, { input_tokens: 30, output_text_tokens: 60000, output_image_tokens: 1120 }],
    ["google/nano-banana-3/layer-decomposition", { image_url: A }, { input_tokens: 2300, output_text_tokens: 58000, output_image_tokens: 4 * 1680 }],
  ]) {
    const quote = await falMeter().quote("run_model", { endpoint_id: endpoint, input }, pricing(1, "units"), signal);
    const usd = Math.round(cost(usage) * 1e6) / 1e6;
    assert.ok(quote.holdUsd >= usd, `${endpoint}: held at ${quote.holdUsd}, under fal's $${usd}`);
    assert.equal(quote.chargeOf(done({ images: [{ url: A }], usage: { ...usage, cost: usd } })), usd, endpoint);
  }
});

test("the weekly check holds them in units at $1, with Nano Banana 3's token rates", async () => {
  const { falTable } = await load();
  for (const endpoint of [NB21, `${NB21}/edit`, SVG]) {
    assert.deepEqual(falTable().endpoints.find((one) => one.endpoint === endpoint), { endpoint, units: ["units"], base: 1, named: ["TOKEN_BILLED"], tokenRates: { input: 1.764, output: 8.823, image: 35.294 } }, endpoint);
  }
});

test("Nano Banana 2.1's other variants and video-to-image stay refused as their family's", async () => {
  const { falRateDecided, rateOf } = await load();
  for (const [endpoint, family] of [[`${NB21}/fast`, NB21], ["google/nano-banana-3/video-to-image", "google/nano-banana-3"]]) {
    assert.equal(falRateDecided(endpoint), false, endpoint);
    assert.deepEqual(rateOf(endpoint, "units", { prompt: "x" }), { unknown: `fal bills ${family} by its settings and ${endpoint} has no rate decided here` });
  }
});

// Gemini Omni Flash (v1, fal's model pages read 2026-12-10) bills by its token usage at $1 a unit: input tokens $1.875
// per million, output tokens $21.875. Its output reports no usage, so a job is held and booked at its bound: its video's
// seconds at 5,792 output tokens a second (720p, the only resolution its endpoints make; Google's Gemini Omni Flash
// model page, read 2026-12-10), text and thinking up to the model's output token limit (65,536), and its input up to the
// model's input token limit (131,072).
const OMNI = "google/gemini-omni-flash";
const omni = (seconds) => Math.ceil(Math.round(((seconds * 5792 + 65536) * 21.875 + 131072 * 1.875) * 1e3) / 1e3) / 1e6;

test("a Gemini Omni Flash job is held at the most its duration lets it use, in units at $1, and booked at that hold", async () => {
  const { falQuote, falRateDecided, falPricedBy, BOUNDED_BY, falMeter } = await load();
  for (const [endpoint, input, usd] of [
    [OMNI, { prompt: "a fox" }, omni(8)],
    [OMNI, { prompt: "a fox", duration: 3, aspect_ratio: "9:16" }, omni(3)],
    [OMNI, { prompt: "a fox", duration: 10 }, omni(10)],
    [`${OMNI}/image-to-video`, { prompt: "a fox", image_url: A, duration: 5 }, omni(5)],
    [`${OMNI}/reference-to-video`, { prompt: "a fox", image_urls: [A, B] }, omni(8)],
    // The edit makes a video as long as the one it is given, which Google edits up to 15 s.
    [`${OMNI}/edit`, { prompt: "make it snow", video_url: "https://v3.fal.media/files/v.mp4" }, omni(15)],
  ]) {
    const label = `${endpoint} ${JSON.stringify(input)}`;
    assert.equal(falRateDecided(endpoint), true, endpoint);
    assert.deepEqual(falPricedBy(endpoint), { length: BOUNDED_BY }, endpoint);
    const quote = await falQuote(endpoint, input, PRICE);
    assert.ok("usd" in quote, `${label}: ${quote.unpriceable}`);
    assert.equal(quote.usd, usd, label);
    const meter = await falMeter().quote("run_model", { endpoint_id: endpoint, input }, pricing(1, "units"), signal);
    assert.equal(meter.holdUsd, usd, label);
    assert.equal(meter.chargeOf(done({ video: { url: "https://v3.fal.media/files/o.mp4" } })), usd, `${label}: no usage reported, booked at its hold`);
  }
  assert.equal(omni(8), 2.69296);
  assert.equal(omni(15), 3.57986);
});

test("a Gemini Omni Flash job with a duration its schema does not allow, or priced in another unit, is refused", async () => {
  const { falQuote } = await load();
  for (const duration of [2, 11, 7.5, "8"]) {
    const quote = await falQuote(OMNI, { prompt: "a fox", duration }, PRICE);
    assert.match(quote.unpriceable ?? "", /asks for duration .*, not a whole number of seconds from 3 to 10$/, String(duration));
  }
  assert.match((await falQuote(OMNI, { prompt: "a fox" }, { unit: "seconds", unitPrice: 0.1 })).unpriceable ?? "", /its bound was decided per unit/);
});
