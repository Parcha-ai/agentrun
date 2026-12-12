// FramePack on fal (image-to-video, F1 and first-last-frame) bills per second of the video it makes, $0.0333 at 480p;
// "720p generations cost 1.5x more than 480p generations" is held at the higher reading, 2.5 times (fal's model pages
// and OpenAPI, read 2026-12-10). Its length follows num_frames, made in sections of 36 frames plus a first frame: a job
// is held at num_frames rounded up to whole sections, plus one frame, at 30 fps (16 fps for first-last-frame, whose page
// sample plays at 16), in whole seconds, and booked at that hold. FILM, RIFE and DWPose bill per compute second, which no input
// bounds, and stay refused. get_pricing is faked; no live fal call.
import assert from "node:assert/strict";
import { test } from "node:test";

const load = () => import("../dist/fal-price.js");
const text = (body) => ({ content: [{ type: "text", text: JSON.stringify(body) }] });
const signal = new AbortController().signal;
const pricing = (unitPrice, unit) => async (tool, args) => {
  assert.equal(tool, "get_pricing");
  return { structuredContent: { prices: [{ endpoint_id: args.endpoint_id, unit, unit_price: unitPrice, currency: "USD" }] } };
};
const SECONDS = { unit: "seconds", unitPrice: 0.0333 };
const IMAGE = "https://v3.fal.media/files/a.png";
const ask = { prompt: "a jellyfish", image_url: IMAGE };
const ends = { ...ask, end_image_url: IMAGE };

const held = [
  // num_frames 180 (its default): 5 sections of 36 and a first frame, 181 frames, 6.03 s at 30 fps: held at 7 s.
  ["fal-ai/framepack", ask, 7, 0.2331],
  // 900 frames, its most: 25 sections, 901 frames, 30.03 s: 31 s, at 720p's $0.08325.
  ["fal-ai/framepack", { ...ask, num_frames: 900, resolution: "720p" }, 31, 2.58075],
  // 30 frames, its least: one section, 37 frames, 1.23 s: 2 s.
  ["fal-ai/framepack/f1", { ...ask, num_frames: 30 }, 2, 0.0666],
  // 200 frames: 6 sections (5.56 rounded up), 217 frames, 7.23 s: 8 s.
  ["fal-ai/framepack/f1", { ...ask, num_frames: 200, resolution: "480p" }, 8, 0.2664],
  // num_frames 240 (its default): 7 sections, 253 frames, 15.81 s at 16 fps: 16 s.
  ["fal-ai/framepack/flf2v", ends, 16, 0.5328],
  // 1800 frames, its most: 50 sections, 1801 frames, 112.56 s at 16 fps: 113 s.
  ["fal-ai/framepack/flf2v", { ...ends, num_frames: 1800 }, 113, 3.7629],
  // At 720p: 113 s at $0.08325.
  ["fal-ai/framepack/flf2v", { ...ends, num_frames: 1800, resolution: "720p" }, 113, 9.40725],
];

for (const [endpoint, input, seconds, usd] of held) {
  test(`${endpoint} ${JSON.stringify({ num_frames: input.num_frames, resolution: input.resolution })} is held at ${seconds} s, $${usd}, and booked at it`, async () => {
    const { falQuote, falRateDecided, falPricedBy, BOUNDED_BY, falMeter } = await load();
    assert.equal(falRateDecided(endpoint), true);
    assert.deepEqual(falPricedBy(endpoint), { length: BOUNDED_BY });
    const quote = await falQuote(endpoint, input, SECONDS);
    assert.ok("usd" in quote, quote.unpriceable);
    assert.equal(quote.units, seconds, quote.words);
    assert.equal(quote.usd, usd, quote.words);
    assert.equal(quote.unit, "seconds");
    const meter = await falMeter().quote("run_model", { endpoint_id: endpoint, input }, pricing(0.0333, "seconds"), signal);
    assert.equal(meter.holdUsd, usd);
    const done = text({ request_id: "00000000-0000-4000-8000-0000000000f1", status: "completed", result: { video: { url: "https://v3.fal.media/files/out.mp4", duration: 1 } } });
    assert.equal(meter.chargeOf(done), usd, "booked at its hold, not a length its output states");
  });
}

test("a raised unit price raises a FramePack hold, never lowers it", async () => {
  const { falQuote } = await load();
  assert.equal((await falQuote("fal-ai/framepack", ask, { unit: "seconds", unitPrice: 0.0666 })).usd, 0.4662);
  assert.equal((await falQuote("fal-ai/framepack", ask, { unit: "seconds", unitPrice: 0.01 })).usd, 0.2331);
});

test("a FramePack job outside its schema is refused: num_frames out of range or not whole, a resolution with no rate", async () => {
  const { falQuote } = await load();
  for (const [endpoint, input, why] of [
    ["fal-ai/framepack", { ...ask, num_frames: 901 }, /num_frames 901/],
    ["fal-ai/framepack/f1", { ...ask, num_frames: 29 }, /num_frames 29/],
    ["fal-ai/framepack/f1", { ...ask, num_frames: 1800 }, /num_frames 1800/],
    ["fal-ai/framepack/flf2v", { ...ends, num_frames: 1801 }, /num_frames 1801/],
    ["fal-ai/framepack", { ...ask, num_frames: 90.5 }, /num_frames 90.5/],
    ["fal-ai/framepack", { ...ask, num_frames: "180" }, /num_frames "180"/],
    ["fal-ai/framepack", { ...ask, resolution: "1080p" }, /resolution/],
  ]) {
    const quote = await falQuote(endpoint, input, SECONDS);
    assert.match(quote.unpriceable ?? "", why, `${endpoint} ${JSON.stringify(input)}: ${JSON.stringify(quote)}`);
  }
});

test("a FramePack job is refused when get_pricing states it in another unit than seconds", async () => {
  const { falQuote } = await load();
  const quote = await falQuote("fal-ai/framepack", ask, { unit: "units", unitPrice: 0.0333 });
  assert.match(quote.unpriceable ?? "", /per second/);
});

test("FILM, RIFE and DWPose bill per compute second, which no input bounds: refused, even under an estimate", async () => {
  const { falQuote, falMeter, falRateDecided, falPricedBy, falTable } = await load();
  const named = new Map(falTable().endpoints.map((entry) => [entry.endpoint, entry.named]));
  for (const [endpoint, input, unitPrice] of [
    ["fal-ai/film", { start_image_url: IMAGE, end_image_url: IMAGE, num_frames: 64, fps: 60, output_type: "video" }, 0.0013],
    ["fal-ai/rife", { start_image_url: IMAGE, end_image_url: IMAGE, num_frames: 8 }, 0.0013],
    ["fal-ai/dwpose", { image_url: IMAGE }, 0.0006],
  ]) {
    assert.equal(falRateDecided(endpoint), false, endpoint);
    assert.equal(falPricedBy(endpoint), undefined, endpoint);
    assert.deepEqual(named.get(endpoint), ["NO_BOUND"], endpoint);
    const quote = await falQuote(endpoint, input, { unit: "seconds", unitPrice });
    assert.match(quote.unpriceable ?? "", /compute second/, `${endpoint}: ${JSON.stringify(quote)}`);
    const estimated = await falMeter({ estimate: true }).quote("run_model", { endpoint_id: endpoint, input }, pricing(unitPrice, "seconds"), signal);
    assert.match(estimated.unpriceable ?? "", /compute second/, `${endpoint}: ${JSON.stringify(estimated)}`);
  }
});
