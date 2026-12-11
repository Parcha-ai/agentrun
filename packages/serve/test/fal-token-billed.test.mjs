// Nano Banana 3 is billed by its token usage: fal's get_pricing states it in "units" at $1 each (a dollar of usage),
// known only after the job. serve quotes each image from fal's per-token rates and holds and books the job at that.
import assert from "node:assert/strict";
import { test } from "node:test";

const load = () => import("../dist/fal-price.js");
const NB3 = "google/nano-banana-3";
// fal's rates, USD per token: input $1.764/M, output text and thinking $8.823/M, output images $35.294/M.
const quote = ({ image, thinking, input }) => Math.ceil(Math.round((image * 35.294 + thinking * 8.823 + input * 1.764) * 1e3) / 1e3) / 1e6;

// Its output token limit per request (Google's model page): an image's text and thinking are held at the rest of it.
const LIMIT = 65536;

test("one image is quoted from its resolution's image tokens, the rest of its output limit and its input, at fal's rates", async () => {
  const { unitsBefore } = await load();
  // No thinking level caps the thinking a request bills: every level is held at the rest of the output limit.
  const table = [
    [{}, { image: 1120, thinking: LIMIT - 1120, input: 4000 }, 0.614928],
    [{ resolution: "2K" }, { image: 1680, thinking: LIMIT - 1680, input: 4000 }, 0.629752],
    [{ resolution: "4K" }, { image: 3780, thinking: LIMIT - 3780, input: 4000 }, 0.685341],
    [{ resolution: "8K" }, { image: 11340, thinking: LIMIT - 11340, input: 4000 }, 0.885462],
    [{ thinking_level: "minimal" }, { image: 1120, thinking: LIMIT - 1120, input: 4000 }, 0.614928],
    [{ thinking_level: "high" }, { image: 1120, thinking: LIMIT - 1120, input: 4000 }, 0.614928],
    [{ thinking_level: null }, { image: 1120, thinking: LIMIT - 1120, input: 4000 }, 0.614928],
    [{ resolution: "4K", thinking_level: "high" }, { image: 3780, thinking: LIMIT - 3780, input: 4000 }, 0.685341],
    [{ resolution: "8K", thinking_level: "high" }, { image: 11340, thinking: LIMIT - 11340, input: 4000 }, 0.885462],
  ];
  for (const [settings, tokens, usd] of table) {
    assert.equal(quote(tokens), usd, JSON.stringify(settings));
    const units = unitsBefore(NB3, "units", { prompt: "", ...settings });
    assert.equal(units.units, usd, JSON.stringify(settings));
    assert.match(units.from, /^1 image at \$[\d.]+ an image: \d+ image tokens for resolution/);
  }
});

test("the prompt and system prompt are held at a token per UTF-8 byte, beyond the input's 4,000: dense or CJK text is never under", async () => {
  const { unitsBefore } = await load();
  const prompt = "x".repeat(10_000);
  const units = unitsBefore(NB3, "units", { prompt, system_prompt: "y".repeat(2_000) });
  assert.equal(units.units, quote({ image: 1120, thinking: LIMIT - 1120, input: 4000 + 12_000 }));
  // 1,000 CJK characters, 3 bytes each: a tokenizer can make one a token of its own, so each is held at 3, not at 1/2.
  const cjk = unitsBefore(NB3, "units", { prompt: "猫".repeat(1_000) });
  assert.equal(cjk.units, quote({ image: 1120, thinking: LIMIT - 1120, input: 4000 + 3_000 }));
});

test("num_images multiplies the quote; a count that is not a whole number above 0 is refused", async () => {
  const { unitsBefore } = await load();
  const one = unitsBefore(NB3, "units", { prompt: "", resolution: "2K" }).units;
  const four = unitsBefore(NB3, "units", { prompt: "", resolution: "2K", num_images: 4 });
  assert.equal(four.units, Math.round(one * 4 * 1e6) / 1e6);
  assert.match(four.from, /^4 images at/);
  for (const num_images of [0, 1.5, "2"]) assert.ok("unknown" in unitsBefore(NB3, "units", { prompt: "", num_images }), String(num_images));
});

test("a search, more generations than num_images, or a setting fal names no rate for is refused, never guessed", async () => {
  const { unitsBefore } = await load();
  for (const [settings, words] of [
    [{ enable_web_search: true }, /enable_web_search true bills each search/],
    [{ enable_image_search: true }, /enable_image_search true bills each search/],
    [{ limit_generations: false }, /limit_generations false lets its prompt ask for more images/],
    [{ resolution: "16K" }, /names no rate for resolution "16K"/],
    [{ thinking_level: "max" }, /names no rate for thinking_level "max"/],
  ]) {
    const units = unitsBefore(NB3, "units", { prompt: "x", ...settings });
    assert.ok("unknown" in units, JSON.stringify(settings));
    assert.match(units.unknown, /^fal bills google\/nano-banana-3 by its token usage, and this job/);
    assert.match(units.unknown, words);
  }
  for (const settings of [{ enable_web_search: false, enable_image_search: false, limit_generations: true }]) {
    assert.ok("units" in unitsBefore(NB3, "units", { prompt: "x", ...settings }));
  }
});

test("it is quoted only in units at get_pricing's own rate; its family's endpoints no input bounds stay refused", async () => {
  const { rateOf, unitsBefore, falRateDecided, falPricedBy } = await load();
  assert.deepEqual(rateOf(NB3, "units", { prompt: "x" }), { ratio: 1, perUnitUsd: 0, words: [] });
  assert.ok("unknown" in rateOf(NB3, "images", { prompt: "x" }));
  assert.equal(falRateDecided(NB3), true);
  assert.equal(falPricedBy(NB3), "count");
  for (const endpoint of [`${NB3}/video-to-image`]) {
    assert.equal(falRateDecided(endpoint), false, endpoint);
    assert.ok("unknown" in rateOf(endpoint, "units", { prompt: "x" }), endpoint);
  }
});

test("the weekly check holds it in units at $1", async () => {
  const { falTable } = await load();
  const entry = falTable().endpoints.find((one) => one.endpoint === NB3);
  assert.deepEqual(entry, { endpoint: NB3, units: ["units"], base: 1, named: ["TOKEN_BILLED"], tokenRates: { input: 1.764, output: 8.823, image: 35.294 } });
  assert.ok(falTable().families.includes(NB3));
});
