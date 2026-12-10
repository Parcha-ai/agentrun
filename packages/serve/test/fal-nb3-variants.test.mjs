// Nano Banana 3's other endpoints (fal's catalog, 2026-12-09) bill by the same token usage as the model, at the same
// rates (each one's model page, read 2026-12-10). Five are quoted from their input: edit, upsample, segment (with its
// objects named), layer-decomposition and dense-perception; svg-layering (an SVG of any length) is held at the model's
// output limit (fal-google.test.mjs). video-to-image (a video of any length) stays refused.
import assert from "node:assert/strict";
import { test } from "node:test";

const load = () => import("../dist/fal-price.js");
const NB3 = "google/nano-banana-3";
const PRICE = { unit: "units", unitPrice: 1 };
// fal's rates, USD per token: input $1.764/M, output text and thinking $8.823/M, output images $35.294/M. A request's
// text and thinking are held at the rest of the model's output limit (65,536 tokens) after its images; at the whole of
// it where its images alone pass it (the limit then does not count them).
const LIMIT = 65536;
const textHeld = (images) => (images <= LIMIT ? LIMIT - images : LIMIT);
const perImage = ({ image, input }) => Math.ceil(Math.round((image * 35.294 + textHeld(image) * 8.823 + input * 1.764) * 1e3) / 1e3) / 1e6;
// An input image, held at Google's most for one (2,240 tokens, ultra_high), at the input rate.
const inputs = (images) => Math.ceil(Math.round(images * 2240 * 1.764 * 1e3) / 1e3) / 1e6;
const job = (outputs, tokens, images) => Math.round((perImage(tokens) * outputs + inputs(images)) * 1e6) / 1e6;
// An endpoint that makes all its outputs in one request: its text, thinking and input once, each output's image tokens apart.
const once = (outputs, { image, input }, images) => Math.ceil(Math.round((outputs * image * 35.294 + textHeld(outputs * image) * 8.823 + (input + images * 2240) * 1.764) * 1e3) / 1e3) / 1e6;
const A = "https://v3.fal.media/files/a.png";
const B = "https://v3.fal.media/files/b.png";
const C = "https://v3.fal.media/files/c.png";

// The thinking level a job names, or its endpoint's default, no longer moves its hold: no level caps the thinking billed.
const priced = [
  // edit: num_images outputs at 1K by default, each input image (and its mask) held once.
  ["/edit", { prompt: "", image_urls: [A, B] }, job(1, { image: 1120, input: 4000 }, 2)],
  ["/edit", { prompt: "", image_urls: [A], mask_url: B, resolution: "2K", num_images: 2 }, job(2, { image: 1680, input: 4000 }, 2)],
  ["/edit", { prompt: "x".repeat(100), image_urls: [A], thinking_level: "high", video_url: null, pdf_url: null }, job(1, { image: 1120, input: 4050 }, 1)],
  // upsample, segment, layer-decomposition and dense-perception make every output in one request: text, thinking and
  // input are held once for the job. upsample: one output per input image, at 2K by default.
  ["/upsample", { image_urls: [A, B, C] }, once(3, { image: 1680, input: 4000 }, 3)],
  ["/upsample", { image_urls: [A], resolution: "8K", thinking_level: "minimal" }, once(1, { image: 11340, input: 4000 }, 1)],
  // segment: one cutout per object named, at 2K by default; the marked copy is an input image too.
  ["/segment", { image_url: A, objects: ["cat", "dog"] }, once(2, { image: 1680, input: 4003 }, 1)],
  ["/segment", { image_url: A, objects: ["cat"], marked_image_url: B, resolution: "4K", thinking_level: "high" }, once(1, { image: 3780, input: 4002 }, 2)],
  // Six 8K cutouts are 68,040 image tokens, past the limit: text and thinking held at the whole of it.
  ["/segment", { image_url: A, objects: ["a", "b", "c", "d", "e", "f"], resolution: "8K" }, once(6, { image: 11340, input: 4003 }, 1)],
  // layer-decomposition: its layers, else num_layers (4 by default), at 2K by default.
  ["/layer-decomposition", { image_url: A }, once(4, { image: 1680, input: 4000 }, 1)],
  ["/layer-decomposition", { image_url: A, num_layers: 6, resolution: "1K", thinking_level: "medium" }, once(6, { image: 1120, input: 4000 }, 1)],
  ["/layer-decomposition", { image_url: A, layers: ["bg", "person", "text"], num_layers: 6 }, once(3, { image: 1680, input: 4006 }, 1)],
  // dense-perception: one map, at 2K by default.
  ["/dense-perception", { image_url: A, task: "metric_depth" }, once(1, { image: 1680, input: 4000 }, 1)],
  ["/dense-perception", { image_url: A, task: "instance_segmentation", target: "car", resolution: "8K" }, once(1, { image: 11340, input: 4002 }, 1)],
];

test("a capped job on each priced Nano Banana 3 endpoint is quoted from its input, at fal's token rates", async () => {
  const { falQuote, falRateDecided, falPricedBy, rateOf } = await load();
  for (const [variant, input, usd] of priced) {
    const endpoint = `${NB3}${variant}`;
    assert.equal(falRateDecided(endpoint), true, endpoint);
    assert.equal(falPricedBy(endpoint), "count", endpoint);
    assert.deepEqual(rateOf(endpoint, "units", input), { ratio: 1, perUnitUsd: 0, words: [] }, endpoint);
    const quote = await falQuote(endpoint, input, PRICE);
    assert.ok("usd" in quote, `${endpoint} ${JSON.stringify(input)}: ${quote.unpriceable}`);
    assert.equal(quote.usd, usd, `${endpoint} ${JSON.stringify(input)}`);
    assert.equal(quote.unit, "units");
  }
});

test("the quote says what it holds: outputs, tokens and input images", async () => {
  const { unitsBefore } = await load();
  const units = unitsBefore(`${NB3}/edit`, "units", { prompt: "", image_urls: [A, B], num_images: 2 });
  assert.match(units.from, /^2 images at \$[\d.]+ an image: 1120 image tokens for resolution "1K", its default/);
  assert.match(units.from, /and 2 input images at up to 2240 tokens each/);
  const layers = unitsBefore(`${NB3}/layer-decomposition`, "units", { image_url: A });
  assert.match(layers.from, /^4 layers \(num_layers 4, its default\) in one request at resolution "2K", its default, thinking_level "high", its default: 1680 image tokens each, up to 58816 text and thinking tokens and 4000 input tokens once, and 1 input image at up to 2240 tokens each$/);
});

test("Nano Banana 3 itself is quoted with no input images", async () => {
  const { falQuote } = await load();
  assert.equal((await falQuote(NB3, { prompt: "" }, PRICE)).usd, 0.614928);
  assert.equal((await falQuote(NB3, { prompt: "", resolution: "2K", num_images: 4 }, PRICE)).usd, Math.round(0.629752 * 4 * 1e6) / 1e6);
});

test("a job whose billed usage its input can't bound is refused, never guessed", async () => {
  const { falQuote } = await load();
  for (const [variant, input, words] of [
    ["/edit", { prompt: "x", image_urls: [A], video_url: "https://v3.fal.media/files/v.mp4" }, /its video_url.*can't be counted before it runs/],
    ["/edit", { prompt: "x", pdf_url: "https://v3.fal.media/files/d.pdf" }, /its pdf_url.*can't be counted before it runs/],
    ["/edit", { prompt: "x", image_urls: A }, /image_urls is not a list of URLs/],
    ["/edit", { prompt: "x", image_urls: [A, 3] }, /image_urls is not a list of URLs/],
    ["/edit", { prompt: "x", image_urls: [A], enable_web_search: true }, /enable_web_search true bills each search/],
    ["/edit", { prompt: "x", image_urls: [A], limit_generations: false }, /limit_generations false/],
    ["/edit", { prompt: "x", image_urls: [A], num_images: 0 }, /num_images/],
    ["/upsample", { image_urls: [] }, /image_urls.*one output per input image/],
    ["/upsample", {}, /image_urls.*one output per input image/],
    ["/upsample", { image_urls: [A], resolution: "1K" }, /names no rate for resolution "1K"/],
    ["/segment", { image_url: A }, /objects.*can't be counted before it runs/],
    ["/segment", { image_url: A, objects: [] }, /objects.*can't be counted before it runs/],
    ["/segment", { image_url: A, objects: ["cat", 1] }, /objects.*can't be counted before it runs/],
    ["/layer-decomposition", { image_url: A, num_layers: 7 }, /num_layers/],
    ["/layer-decomposition", { image_url: A, layers: ["bg", "fg"] }, /layers/],
    ["/dense-perception", { image_url: A, task: "metric_depth", thinking_level: "max" }, /names no rate for thinking_level "max"/],
  ]) {
    const quote = await falQuote(`${NB3}${variant}`, input, PRICE);
    assert.ok("unpriceable" in quote, `${variant} ${JSON.stringify(input)}`);
    assert.match(quote.unpriceable, /^fal bills google\/nano-banana-3\/[a-z-]+ by its token usage, and this job/, `${variant} ${JSON.stringify(input)}`);
    assert.match(quote.unpriceable, words, `${variant} ${JSON.stringify(input)}`);
  }
});

test("video-to-image stays refused as its family's", async () => {
  const { falQuote, falRateDecided, rateOf } = await load();
  for (const variant of ["/video-to-image"]) {
    const endpoint = `${NB3}${variant}`;
    assert.equal(falRateDecided(endpoint), false, endpoint);
    assert.deepEqual(rateOf(endpoint, "units", { prompt: "x" }), { unknown: `fal bills ${NB3} by its settings and ${endpoint} has no rate decided here` });
    assert.ok("unpriceable" in (await falQuote(endpoint, { prompt: "x", video_url: A }, PRICE)), endpoint);
  }
});

test("the daily check holds each priced endpoint in units at $1, with the model's token rates", async () => {
  const { falTable, decidedRates } = await load();
  const rates = { input: 1.764, output: 8.823, image: 35.294 };
  const variants = ["", "/edit", "/upsample", "/segment", "/layer-decomposition", "/dense-perception", "/svg-layering"];
  for (const variant of variants) {
    const endpoint = `${NB3}${variant}`;
    assert.deepEqual(falTable().endpoints.find((one) => one.endpoint === endpoint), { endpoint, units: ["units"], base: 1, named: ["TOKEN_BILLED"], tokenRates: rates }, endpoint);
  }
  assert.deepEqual(decidedRates().tokenBilled.filter((endpoint) => endpoint === NB3 || endpoint.startsWith(`${NB3}/`)), variants.map((variant) => `${NB3}${variant}`));
});
