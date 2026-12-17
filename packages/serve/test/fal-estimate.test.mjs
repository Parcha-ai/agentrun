// fal-price.ts worstJob: a fal job serve can't price from its input is held at its worst case rather than refused, when
// the operator leaves estimates on (AGENT_FAL_ESTIMATE, falEstimating): the most the model's own fal OpenAPI input schema
// lets one job make (fal-length-rule.ts falWorstOf), at fal's unit price for it, booked at that hold whatever its output
// states. Never one unit, never a fixed length: a unit no schema bounds, or a schema that bounds nothing, stays refused.
// A job serve can price is priced as before; a price of $0, or a model fal bills by its tokens, stays unpriceable. The
// documents are fal's own, read 2026-12-10 and trimmed to their submit request's input (fixtures/fal-openapi-worst.json);
// no test reads the network.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { falEstimating, falMeter, falQuote } from "../dist/fal-price.js";
import { falLengthRules, falWorstOf } from "../dist/fal-length-rule.js";
import { AGENTRUN_ENV } from "../dist/runner/run-env.js";

const RECORDED = JSON.parse(readFileSync(new URL("./fixtures/fal-openapi-worst.json", import.meta.url), "utf8"));
/** `endpoint`'s recorded document as another endpoint's (`as`): a model with that schema that no table here names, as
 *  Kling 2.6, Pixverse v5, Mirelo SFX 2.0 and Hailuo 02 are named in fal-rate-tables.ts (held at their own bound). */
function like(endpoint, as) {
  const doc = structuredClone(RECORDED[endpoint]);
  doc.info["x-fal-metadata"].endpointId = as;
  doc.paths = { [`/${as}`]: doc.paths[`/${endpoint}`] };
  return doc;
}
const AUDIO_SWITCH = "example/kling-2.6-schema";
const PER_VIDEO_SETTINGS = "example/pixverse-v5-schema";
const SAMPLES = "example/mirelo-sfx-schema";
const ONE_VIDEO = "example/hailuo-02-schema";
const DOCS = {
  ...RECORDED,
  [AUDIO_SWITCH]: like("fal-ai/kling-video/v2.6/pro/text-to-video", AUDIO_SWITCH),
  [PER_VIDEO_SETTINGS]: like("fal-ai/pixverse/v5/text-to-video", PER_VIDEO_SETTINGS),
  [SAMPLES]: like("mirelo-ai/sfx2.0/text-to-audio", SAMPLES),
  [ONE_VIDEO]: like("fal-ai/minimax/hailuo-02/pro/text-to-video", ONE_VIDEO),
};
/** Length rules over the recorded documents: one with none recorded fails as fal's 404. */
const lengths = () => falLengthRules({ read: async (endpoint) => {
  if (!Object.hasOwn(DOCS, endpoint)) throw new Error("fal's OpenAPI answered 404");
  return structuredClone(DOCS[endpoint]);
} });
const worstQuote = (endpoint, input, price) => falQuote(endpoint, input, price, { estimate: true, lengths: lengths() });

/** Kling v3 pro text-to-video: duration "3" to "15", multi_prompt shots each "1" to "15", generate_audio on by default
 *  (fal-price.ts kling: $0.168 a second with audio against get_pricing's $0.14). */
const KLING_V3 = "fal-ai/kling-video/v3/pro/text-to-video";
const MULTI_SHOT = { prompt: "a fox", duration: "5", multi_prompt: [{ prompt: "runs", duration: "10" }, { prompt: "sleeps", duration: "15" }] };
/** Kling v4 flash text-to-video: duration an integer, 3 to 20; one resolution. */
const FLASH = "kling/v4/flash/text-to-video";
const near = (a, b) => typeof a === "number" && Math.abs(a - b) < 1e-9;

test("the operator's switch: estimates are on unless AGENT_FAL_ESTIMATE is off", () => {
  assert.equal(falEstimating({}), true);
  assert.equal(falEstimating({ AGENT_FAL_ESTIMATE: "on" }), true);
  assert.equal(falEstimating({ AGENT_FAL_ESTIMATE: "off" }), false);
  assert.equal(falEstimating({ AGENT_FAL_ESTIMATE: " OFF " }), false);
});

test("the switch reaches the run's process, where its fal tool holds each job", () => {
  assert.ok(AGENTRUN_ENV.includes("AGENT_FAL_ESTIMATE"));
});

test("a Kling v3 job with shots is held at the longer of its duration's most and its shots' sum, at its settings' rate", async () => {
  const price = { unit: "seconds", unitPrice: 0.14 };
  assert.ok("unpriceable" in (await falQuote(KLING_V3, MULTI_SHOT, price, { lengths: lengths() })), "estimates are the caller's choice: off by default");
  const quote = await worstQuote(KLING_V3, MULTI_SHOT, price);
  assert.equal(quote.units, 25, JSON.stringify(quote));
  assert.ok(near(quote.usd, 4.2), `25 s at $0.168 (audio on, its default): ${JSON.stringify(quote)}`);
  assert.equal(quote.unit, "seconds");
  assert.match(quote.words, /^estimated: /);
  assert.match(quote.words, /multi_prompt/);
  assert.match(quote.words, /25 seconds/);
  // Shots shorter than the duration's most are held at that most: fal may bill either.
  const short = await worstQuote(KLING_V3, { ...MULTI_SHOT, multi_prompt: [{ prompt: "runs", duration: "3" }] }, price);
  assert.equal(short.units, 15, JSON.stringify(short));
  // A shot that names no length is held at the most a shot may be.
  const unnamed = await worstQuote(KLING_V3, { ...MULTI_SHOT, multi_prompt: [{ prompt: "runs" }, { prompt: "sleeps", duration: "4" }] }, price);
  assert.equal(unnamed.units, 19, JSON.stringify(unnamed));
});

test("a job that names no length is held at the longest its schema allows, never at ten seconds", async () => {
  const flash = await worstQuote(FLASH, { prompt: "a fox" }, { unit: "seconds", unitPrice: 0.07 });
  assert.equal(flash.units, 20, JSON.stringify(flash));
  assert.ok(near(flash.usd, 1.4), JSON.stringify(flash));
  assert.match(flash.words, /^estimated: .*duration up to 20 s/);
  // A Kling v3 job with no duration and no shots: 15 s.
  const kling = await worstQuote(KLING_V3, { prompt: "a fox", generate_audio: false }, { unit: "seconds", unitPrice: 0.14 });
  assert.equal(kling.units, 15);
  assert.ok(near(kling.usd, 2.1), `audio off, at get_pricing's $0.14 (its floor): ${JSON.stringify(kling)}`);
  // Veo 3.1 at 4k with audio: its "8s", at the model page's $0.60.
  const veo = await worstQuote("fal-ai/veo3.1", { prompt: "a fox", resolution: "4k" }, { unit: "seconds", unitPrice: 0.4 });
  assert.equal(veo.units, 8, JSON.stringify(veo));
  assert.ok(near(veo.usd, 4.8), JSON.stringify(veo));
});

test("a unit of time other than a second is held in whole units of it", async () => {
  for (const { unit, unitPrice, units } of [
    { unit: "minutes", unitPrice: 0.6, units: 1 },
    { unit: "5 seconds", unitPrice: 0.5, units: 4 },
    { unit: "30 seconds", unitPrice: 0.3, units: 1 },
    { unit: "hours", unitPrice: 10, units: 1 },
  ]) {
    const quote = await worstQuote(FLASH, { prompt: "a fox" }, { unit, unitPrice });
    assert.equal(quote.units, units, `${unit}: ${JSON.stringify(quote)}`);
    assert.ok(near(quote.usd, units * unitPrice), `${unit}: ${JSON.stringify(quote)}`);
    assert.match(quote.words, /^estimated: /);
  }
});

test("a count of outputs is held at the most outputs its schema allows, 1 where it has no count", async () => {
  // Hailuo 02 pro's schema: no count, no settings: one video.
  const hailuo = await worstQuote(ONE_VIDEO, { prompt: "a fox" }, { unit: "videos", unitPrice: 0.48 });
  assert.equal(hailuo.units, 1, JSON.stringify(hailuo));
  assert.ok(near(hailuo.usd, 0.48));
  assert.match(hailuo.words, /^estimated: .*1 video \(one output: its input has no count of outputs\)/);
  // Seedream v4: num_images up to 6 generations, each up to max_images 6 images.
  const seedream = await worstQuote("fal-ai/bytedance/seedream/v4/text-to-image", { prompt: "a fox", num_images: "two" }, { unit: "images", unitPrice: 0.03 });
  assert.equal(seedream.units, 36, JSON.stringify(seedream));
  assert.ok(near(seedream.usd, 1.08));
  assert.match(seedream.words, /max_images up to 6/);
  // Mirelo SFX 2.0's schema: duration up to 600 s, num_samples up to 4 ("Billed per sample": the count multiplied).
  const mirelo = await worstQuote(SAMPLES, { prompt: "rain", num_samples: 2 }, { unit: "seconds", unitPrice: 0.001 });
  assert.equal(mirelo.units, 2400, JSON.stringify(mirelo));
  assert.match(mirelo.words, /duration up to 600 s, × num_samples up to 4/);
});

test("per megapixel, the most images at the largest size its schema allows", async () => {
  // FLUX.1 dev: num_images up to 4, image_size a preset or a width and height up to 14142 each (191 megapixels).
  const flux = await worstQuote("fal-ai/flux/dev", { prompt: "a fox", image_size: "auto" }, { unit: "megapixels", unitPrice: 0.025 });
  assert.equal(flux.units, 764, JSON.stringify(flux));
  assert.ok(near(flux.usd, 19.1), JSON.stringify(flux));
  // Seedream v4's image_size takes "auto_4K", whose pixels fal does not state: no largest size, refused.
  const seedream = await worstQuote("fal-ai/bytedance/seedream/v4/text-to-image", { prompt: "a fox", image_size: "auto_4K" }, { unit: "megapixels", unitPrice: 0.01 });
  assert.match(seedream.unpriceable ?? "", /auto/, JSON.stringify(seedream));
});

test("never one unit or a fixed length: a unit no schema bounds, or a schema that bounds nothing, stays refused", async () => {
  const refused = [
    // Units no field of a schema bounds.
    [FLASH, { unit: "compute seconds", unitPrice: 0.001 }, /compute second/],
    [FLASH, { unit: "input seconds", unitPrice: 0.02 }, /input second/],
    [FLASH, { unit: "units", unitPrice: 0.5 }, /units/],
    [FLASH, { unit: "1000 characters", unitPrice: 0.3 }, /1000 characters/],
    [FLASH, { unit: "16 frames", unitPrice: 0.04 }, /16 frames/],
    // A length no field bounds: LatentSync's is its input video's.
    ["fal-ai/latentsync", { unit: "seconds", unitPrice: 0.2 }, /no duration field/],
    // A rate its settings may change that no rate here names: Kling 2.6's audio doubles it.
    [AUDIO_SWITCH, { unit: "seconds", unitPrice: 0.07 }, /generate_audio/],
    // A price per video whose length and resolution are settings.
    [PER_VIDEO_SETTINGS, { unit: "videos", unitPrice: 0.2 }, /resolution|duration/],
    // No schema read.
    ["fal-ai/not-recorded", { unit: "seconds", unitPrice: 0.1 }, /404/],
  ];
  for (const [endpoint, price, why] of refused) {
    const quote = await worstQuote(endpoint, { prompt: "x" }, price);
    assert.ok("unpriceable" in quote, `${endpoint} per ${price.unit}: ${JSON.stringify(quote)}`);
    assert.match(quote.unpriceable, /nor can a job of it be held at its worst case/);
    assert.match(quote.unpriceable, why, quote.unpriceable);
  }
});

test("a job serve can price is priced from its input, estimates on or off", async () => {
  const input = { prompt: "a chair", num_images: 3 };
  const price = { unit: "images", unitPrice: 0.04 };
  const exact = await falQuote("fal-ai/recraft/v3/text-to-image", input, price);
  const withEstimates = await worstQuote("fal-ai/recraft/v3/text-to-image", input, price);
  assert.deepEqual(withEstimates, exact);
  assert.ok(near(exact.usd, 0.12));
  // A Kling v3 job that names its duration: that duration, not the most.
  const named = await worstQuote(KLING_V3, { prompt: "a fox", duration: "5" }, { unit: "seconds", unitPrice: 0.14 });
  assert.equal(named.units, 5);
  assert.doesNotMatch(named.words, /estimated/);
});

test("a price of $0, a model fal bills by its tokens and a bounded model's refusal stay unpriceable with estimates on", async () => {
  const free = await worstQuote("fal-ai/flux/schnell", { prompt: "x" }, { unit: "megapixels", unitPrice: 0 });
  assert.match(free.unpriceable ?? "", /\$0 per megapixel/);
  const tokens = await worstQuote("fal-ai/some/llm", { prompt: "x" }, { unit: "units", unitPrice: 0.000002 });
  assert.ok("unpriceable" in tokens, JSON.stringify(tokens));
  // A model with a bound of its own (BOUNDED) is held at that bound or refused by it, never at a schema's worst case.
  const seedance = await worstQuote("bytedance/seedance-2.0/fast/text-to-video", { prompt: "x", duration: "3" }, { unit: "1000 tokens", unitPrice: 0.0112 });
  assert.ok("unpriceable" in seedance, JSON.stringify(seedance));
  assert.doesNotMatch(seedance.unpriceable, /worst case/);
  const auto = await worstQuote("bytedance/seedance-2.0/fast/text-to-video", { prompt: "x" }, { unit: "1000 tokens", unitPrice: 0.0112 });
  assert.ok("usd" in auto, JSON.stringify(auto));
  // Held at its own bound ("auto": the longest it takes, an estimated length), never at the schema's worst case.
  assert.match(auto.words, /^estimated: fal's model page for bytedance\/seedance-2\.0\/fast\/text-to-video: .*held at the longest it takes, 15 s\)$/, auto.words);
  assert.doesNotMatch(auto.words, /lets one job make/);
  const hailuo = await worstQuote("fal-ai/minimax/hailuo-02/pro/text-to-video", { prompt: "x" }, { unit: "videos", unitPrice: 0.48 });
  assert.ok("unpriceable" in hailuo, JSON.stringify(hailuo));
  assert.doesNotMatch(hailuo.unpriceable, /worst case/);
});

test("the run's meter holds a job at its worst case and books it there, whatever units its output states", async () => {
  const ask = async () => ({ structuredContent: { prices: [{ endpoint_id: KLING_V3, unit_price: 0.14, unit: "seconds", currency: "USD" }] } });
  const signal = new AbortController().signal;
  const off = await falMeter({ onlyFalMedia: true, lengths: lengths() }).quote("run_model", { endpoint_id: KLING_V3, input: MULTI_SHOT }, ask, signal);
  assert.ok(off.unpriceable, "off by default: refused");
  const quote = await falMeter({ onlyFalMedia: true, estimate: true, lengths: lengths() }).quote("run_model", { endpoint_id: KLING_V3, input: MULTI_SHOT }, ask, signal);
  assert.equal(quote.unpriceable, undefined);
  assert.ok(near(quote.holdUsd, 4.2), JSON.stringify(quote));
  assert.match(quote.basis, /^estimated: /);
  const done = { structuredContent: { request_id: "r-1", status: "completed", result: { video: { url: "https://v3.fal.media/files/x.mp4", duration: 15 } } } };
  assert.ok(near(quote.chargeOf(done), 4.2), `booked at its hold: ${quote.chargeOf(done)}`);
});

test("the schema reading: longest output, most outputs, largest image, and what makes one rate untrusted", () => {
  const flash = falWorstOf(DOCS[FLASH], FLASH);
  assert.deepEqual(flash.seconds, { seconds: 20, from: "duration up to 20 s" });
  assert.deepEqual(flash.outputs, { n: 1, from: "one output: its input has no count of outputs" });
  assert.equal(flash.rated, undefined, "one resolution is no setting");
  const kling = falWorstOf(DOCS[KLING_V3], KLING_V3);
  assert.equal(kling.seconds.seconds, 15);
  assert.deepEqual(kling.seconds.parts, { field: "multi_prompt", length: "duration", most: 15, values: ["1", "2", "3", "4", "5", "6", "7", "8", "9", "10", "11", "12", "13", "14", "15"] });
  assert.match(kling.rated, /generate_audio/);
  const flux = falWorstOf(DOCS["fal-ai/flux/dev"], "fal-ai/flux/dev");
  assert.deepEqual(flux.megapixels, { megapixels: 191, from: "image_size up to 14142x14142" });
  assert.deepEqual(flux.outputs, { n: 4, from: "num_images up to 4" });
  const pixverse = falWorstOf(DOCS[PER_VIDEO_SETTINGS], PER_VIDEO_SETTINGS);
  assert.match(pixverse.lengthSetting, /duration/);
  assert.match(falWorstOf(DOCS["fal-ai/latentsync"], "fal-ai/latentsync").seconds.why, /no duration field/);
});

test("the fal tool tells the agent a job its input can't price is held at its worst case where estimates are on, sent unpriced where they are off", async () => {
  const { falDescription } = await import("../dist/fal-gateway.js");
  const on = falDescription([], "gateway", undefined, false, true);
  assert.match(on, /held and charged at its worst case, fal's price for the most the model's own input schema lets one job make/);
  assert.doesNotMatch(on, /ten seconds/);
  assert.match(falDescription([], "gateway"), /a job without a quote runs at the gateway's stated charge/);
});
