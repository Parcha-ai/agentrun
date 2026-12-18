// fal prices some models per "requests" or per "generations" (its pricing API's units): one a call, or as many as a
// count field of the job's input asks for. Each endpoint's model page and fal OpenAPI (read 2026-12-10) decide which.
import assert from "node:assert/strict";
import { test } from "node:test";

const load = () => import("../dist/fal-price.js");
const at = (unit, unitPrice) => ({ unit, unitPrice });
const micro = (usd) => Math.round(usd * 1e6) / 1e6;

// One a call: a single song, track, voice, image or audio each, and no field asks for more.
const ONE_A_CALL = [
  ...["mureka/api/song/describe", "mureka/api/song/edit", "mureka/api/song/recognize", "mureka/api/song/transcribe", "mureka/api/voice/clone",
    "mureka/v8/generate/soundtrack", "mureka/v8/generate/track", "mureka/v8/song/extend", "mureka/v9.5/generate/soundtrack", "mureka/v9/generate/soundtrack"].map((endpoint) => [endpoint, "requests"]),
  ...["fal-ai/bria/eraser", "fal-ai/bria/expand", "fal-ai/feynobg", "smoretalk-ai/rembg-enhance", "fal-ai/kling-video/create-voice", "fal-ai/kling-video/v1/tts",
    "fal-ai/minimax-music", "fal-ai/minimax-music/v1.5", "fal-ai/minimax-music/v2", "google/lyria-3.5"].map((endpoint) => [endpoint, "generations"]),
];
// As many as a field asks for, from 1 to 4, at its OpenAPI default when left out.
const COUNTED = [
  ["fal-ai/bria/background/replace", "num_images", 1],
  ["fal-ai/bria/genfill", "num_images", 1],
  ["fal-ai/bria/product-shot", "num_results", 1],
  ["fal-ai/bria/reimagine", "num_results", 1],
  ["fal-ai/bria/text-to-image/base", "num_images", 4],
  ["fal-ai/bria/text-to-image/fast", "num_images", 4],
  ["fal-ai/bria/text-to-image/hd", "num_images", 4],
  ["fal-ai/fashn/tryon/v1.5", "num_samples", 1],
  ["fal-ai/fashn/tryon/v1.6", "num_samples", 1],
];

test("a capped job on a model fal prices per request or generation is held at one a call", async () => {
  const { falQuote, falPricedBy } = await load();
  for (const [endpoint, unit] of ONE_A_CALL) {
    assert.equal(falPricedBy(endpoint), "count", endpoint);
    const quote = await falQuote(endpoint, { prompt: "x" }, at(unit, 0.1));
    assert.ok("usd" in quote, `${endpoint}: ${quote.unpriceable}`);
    assert.deepEqual({ usd: quote.usd, units: quote.units, unit: quote.unit }, { usd: 0.1, units: 1, unit }, endpoint);
  }
  // A field these endpoints don't take asks for nothing more: fal makes one.
  assert.equal((await falQuote("google/lyria-3.5", { prompt: "x", num_images: 4 }, at("generations", 0.08))).usd, 0.08);
});

test("a capped job on a model fal counts by a field is held at that many, its default when left out", async () => {
  const { falQuote } = await load();
  for (const [endpoint, field, fallback] of COUNTED) {
    const unpriced = await falQuote(endpoint, { prompt: "x" }, at("generations", 0.04));
    assert.ok("usd" in unpriced, `${endpoint}: ${unpriced.unpriceable}`);
    assert.equal(unpriced.units, fallback, endpoint);
    assert.equal(unpriced.usd, micro(0.04 * fallback), endpoint);
    assert.match(unpriced.words, new RegExp(`${field} ${fallback}, its default`), endpoint);
    for (const n of [1, 3, 4]) {
      const quote = await falQuote(endpoint, { prompt: "x", [field]: n }, at("generations", 0.04));
      assert.deepEqual({ usd: quote.usd, units: quote.units }, { usd: micro(0.04 * n), units: n }, `${endpoint} ${field} ${n}`);
    }
  }
});

test("a count outside the field's range, or a unit other than the one decided, is refused", async () => {
  const { falQuote } = await load();
  for (const n of [0, 5, 1.5, "2", -1]) {
    const quote = await falQuote("fal-ai/bria/text-to-image/hd", { prompt: "x", num_images: n }, at("generations", 0.04));
    assert.ok("unpriceable" in quote, String(n));
    assert.match(quote.unpriceable, /num_images .* not a whole number from 1 to 4/, String(n));
  }
  const relabelled = await falQuote("mureka/api/voice/clone", { audio_url: "https://v3.fal.media/files/a.mp3" }, at("generations", 5));
  assert.match(relabelled.unpriceable, /per generation, and how many one job makes was decided per request/);
});

test("a model fal prices per request or generation with no rule decided here stays refused", async () => {
  const { falQuote } = await load();
  // bria/background/remove: its page bills a prompt at another rate; cassetteai's sound effects: no rate on its page and a duration.
  for (const endpoint of ["fal-ai/bria/background/remove", "cassetteai/sound-effects-generator", "someone/new-model"]) {
    const quote = await falQuote(endpoint, { image_url: "https://v3.fal.media/files/a.png", duration: 30 }, at("generations", 0.03));
    assert.ok("unpriceable" in quote, endpoint);
    assert.match(quote.unpriceable, new RegExp(`fal bills ${endpoint.replace(/[/.]/g, "\\$&")} per generation, and how many one job makes is not decided here`));
  }
});

test("the daily check holds each named endpoint in its unit", async () => {
  const { falTable } = await load();
  const table = falTable();
  for (const [endpoint, unit] of [...ONE_A_CALL, ...COUNTED.map(([endpoint]) => [endpoint, "generations"])]) {
    assert.deepEqual(table.endpoints.find((one) => one.endpoint === endpoint), { endpoint, units: [unit], named: ["CALL_COUNTS"] }, endpoint);
  }
  assert.ok(!table.countedBefore.includes("generations") && !table.countedBefore.includes("requests"), "only the endpoints named here are priced in them");
});
