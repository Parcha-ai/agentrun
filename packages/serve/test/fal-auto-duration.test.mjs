// fal video and sound models whose length defaults to "auto" (the model picks it), or that bill a resolution tier
// get_pricing's one rate doesn't: each job is held at fal's list price for it, from its model page and OpenAPI (read
// 2026-12-10), never under it.
//  - FLUX 3 and 3.1 video (and 3.1 fast), LTX 2.5 text- and image-to-video, ElevenLabs sound effects v2 and v3: per second
//    at the rate the page states for the job's resolution. A length the job names is exact; "auto" or none is held at
//    the longest its OpenAPI takes, an estimate charged at that hold and lowered to the length its output states (at the
//    hold when it states none).
//  - Seedance 2.0 and 2.5: per 1,000 tokens of output video; "auto" is held at the longest duration it takes (15 s, 30 s),
//    an estimate charged at that hold, lowered to a cost fal states, as fal reports no usage. Seedance 2.0 mini's text- and image-to-video at $0.007 per 1,000
//    tokens, its page's rate.
//  - Gemini Omni Flash v1.2 text- and image-to-video: per second at the resolution's rate, plus input tokens at $1.50
//    per million, held at the model's 131,072-token input limit. Its reference-to-video also bills text and thought
//    output tokens at a rate its page does not state: refused.
//  - MiniMax H3 Max reference-to-video: per second of the requested duration at the resolution's rate, plus reference
//    tokens past 4,096 at $0.02 per 1,000; reference images held at 2,560 tokens each (5:2, the widest shape it takes).
//    Reference videos, audio, frame images and a target audio track, whose tokens no input bounds, are refused. H3 Max
//    Turbo is priced only with no references, as its page states no tokens a reference counts.
// get_pricing is faked; no live fal call.
import assert from "node:assert/strict";
import { test } from "node:test";

const load = () => import("../dist/fal-price.js");
const text = (body) => ({ content: [{ type: "text", text: JSON.stringify(body) }] });
const signal = new AbortController().signal;
const pricing = (unitPrice, unit) => async (tool, args) => {
  assert.equal(tool, "get_pricing");
  return { structuredContent: { prices: [{ endpoint_id: args.endpoint_id, unit, unit_price: unitPrice, currency: "USD" }] } };
};
const done = (result) => text({ request_id: "00000000-0000-4000-8000-0000000000d1", status: "completed", result });
/** USD rounded to the micro-dollar, as a hold is. */
const usd = (n) => Math.round(n * 1e6) / 1e6;
const near = (a, b) => typeof a === "number" && Math.abs(a - b) <= 1.5e-6;
const A = "https://v3b.fal.media/files/b/x/a.png";
const V = "https://v3b.fal.media/files/b/x/v.mp4";
const S = "https://v3b.fal.media/files/b/x/s.mp3";

// [endpoint, fal unit, get_pricing's unit price, input, USD held]. Rates from each model page, worked out by hand.
const perSecond = [
  // FLUX 3: $0.17 a second at 720p (its default), $0.29 at 1080p, $0.32 at 1440p, $0.47 at 2160p; up to 20 s.
  ["blackforestlabs/flux-3/text-to-video", "seconds", 0.085, { prompt: "a fox" }, 20 * 0.17],
  ["blackforestlabs/flux-3/text-to-video", "seconds", 0.085, { prompt: "a fox", duration: "auto", resolution: "2160p" }, 20 * 0.47],
  ["blackforestlabs/flux-3/text-to-video", "seconds", 0.085, { prompt: "a fox", duration: 6, resolution: "1080p" }, 6 * 0.29],
  ["blackforestlabs/flux-3/image-to-video", "seconds", 0.085, { prompt: "a fox", image_url: A }, 20 * 0.17],
  ["blackforestlabs/flux-3/text-to-video/draft", "seconds", 0.03, { prompt: "a fox" }, 20 * 0.06],
  ["blackforestlabs/flux-3/image-to-video/draft", "seconds", 0.03, { prompt: "a fox", image_url: A, duration: "auto" }, 20 * 0.06],
  ["blackforestlabs/flux-3/extend-video", "seconds", 0.205, { prompt: "a fox", video_url: V }, 20 * 0.41],
  ["blackforestlabs/flux-3/extend-video", "seconds", 0.205, { prompt: "a fox", video_url: V, resolution: "1080p", duration: 5 }, 5 * 0.53],
  ["blackforestlabs/flux-3/extend-video/draft", "seconds", 0.06, { prompt: "a fox", video_url: V }, 20 * 0.12],
  // FLUX 3.1: $0.12 / $0.22 / $0.28 / $0.41 (reference-to-video $0.13 / $0.23 / $0.30 / $0.44).
  ["blackforestlabs/flux-3.1/text-to-video", "seconds", 0.12, { prompt: "a fox" }, 20 * 0.12],
  ["blackforestlabs/flux-3.1/image-to-video", "seconds", 0.12, { prompt: "a fox", image_url: A, resolution: "1440p" }, 20 * 0.28],
  ["blackforestlabs/flux-3.1/reference-to-video", "seconds", 0.13, { prompt: "a fox", image_urls: [A], video_urls: [V] }, 20 * 0.13],
  // FLUX 3.1 fast: $0.10 / $0.20 / $0.26 / $0.39 (reference-to-video $0.11 / $0.21 / $0.28 / $0.42).
  ["blackforestlabs/flux-3.1/fast/text-to-video", "seconds", 0.1, { prompt: "a fox" }, 20 * 0.1],
  ["blackforestlabs/flux-3.1/fast/text-to-video", "seconds", 0.1, { prompt: "a fox", duration: 7, resolution: "2160p" }, 7 * 0.39],
  ["blackforestlabs/flux-3.1/fast/image-to-video", "seconds", 0.1, { prompt: "a fox", image_url: A, resolution: "1080p" }, 20 * 0.2],
  ["blackforestlabs/flux-3.1/fast/reference-to-video", "seconds", 0.11, { prompt: "a fox" }, 20 * 0.11],
  ["blackforestlabs/flux-3.1/fast/reference-to-video", "seconds", 0.11, { prompt: "a fox", resolution: "1440p", duration: 10 }, 10 * 0.28],
  // LTX 2.5: fast $0.09 / $0.13 (1080p, its default) / $0.19 / $0.30 up to 20 s; pro $0.12 / $0.17 up to 10 s.
  ["lightricks/ltx-2.5/text-to-video/fast", "units", 0.01, { prompt: "a fox" }, 20 * 0.13],
  ["lightricks/ltx-2.5/text-to-video/fast", "units", 0.01, { prompt: "a fox", duration: "auto", resolution: "2160p" }, 20 * 0.3],
  ["lightricks/ltx-2.5/image-to-video/fast", "units", 0.01, { prompt: "a fox", image_url: A, duration: 8, resolution: "720p" }, 8 * 0.09],
  ["lightricks/ltx-2.5/text-to-video/pro", "units", 0.01, { prompt: "a fox" }, 10 * 0.17],
  ["lightricks/ltx-2.5/image-to-video/pro", "units", 0.01, { prompt: "a fox", image_url: A, resolution: "720p" }, 10 * 0.12],
  // ElevenLabs sound effects: $0.002 a second, up to 22 s (v2) and 30 s (v3); left out or null, the model picks.
  ["fal-ai/elevenlabs/sound-effects/v2", "seconds", 0.002, { text: "a door creaks" }, 22 * 0.002],
  ["fal-ai/elevenlabs/sound-effects/v2", "seconds", 0.002, { text: "a door creaks", duration_seconds: null }, 22 * 0.002],
  ["fal-ai/elevenlabs/sound-effects/v2", "seconds", 0.002, { text: "a door creaks", duration_seconds: 3.5 }, 4 * 0.002],
  ["elevenlabs/sound-effects/v3", "seconds", 0.002, { text: "a door creaks" }, 30 * 0.002],
  // Gemini Omni Flash v1.2: $0.0273 at 360p, $0.0819 at 720p (its default), $0.1229 at 1080p, $0.2457 at 4k, a second
  // of its duration (8 s by default, 3 to 15), plus up to 131,072 input tokens at $1.50 per million ($0.196608).
  ["google/gemini-omni-flash/v1.2/text-to-video", "seconds", 0.0273, { prompt: "a fox" }, 8 * 0.0819 + 0.196608],
  ["google/gemini-omni-flash/v1.2/text-to-video", "seconds", 0.0273, { prompt: "a fox", duration: 15, resolution: "4k" }, 15 * 0.2457 + 0.196608],
  ["google/gemini-omni-flash/v1.2/image-to-video", "seconds", 0.0273, { prompt: "a fox", image_url: A, duration: 3, resolution: "360p" }, 3 * 0.0273 + 0.196608],
  // H3 Max reference-to-video: $0.05 at 480P, $0.08 at 768P (its default), $0.16 at 1080P a second of the duration asked
  // (5 s by default), plus reference tokens past 4,096 at $0.02 per 1,000, each reference image held at 2,560.
  ["minimax/h3-max/reference-to-video", "seconds", 0.05, { prompt: "a fox", prompt_expansion_mode: "balanced" }, 5 * 0.08],
  ["minimax/h3-max/reference-to-video", "seconds", 0.05, { prompt: "a fox", duration: 2.5, resolution: "480P" }, 2.5 * 0.05],
  ["minimax/h3-max/reference-to-video", "seconds", 0.05, { prompt: "a fox", reference_image_urls: [A] }, 5 * 0.08],
  ["minimax/h3-max/reference-to-video", "seconds", 0.05, { prompt: "a fox", reference_image_urls: [A, A] }, 5 * 0.08 + (2 * 2560 - 4096) * 0.00002],
  ["minimax/h3-max/reference-to-video", "seconds", 0.05, { prompt: "a fox", duration: 15, resolution: "1080P", reference_image_urls: Array(9).fill(A) }, 15 * 0.16 + (9 * 2560 - 4096) * 0.00002],
  // H3 Max Turbo: its page states $0.025 at 480P, $0.04 at 768P, $0.08 at 1080P, while get_pricing states $0.05: each
  // is held at the higher.
  ["minimax/h3-max-turbo/reference-to-video", "seconds", 0.05, { prompt: "a fox", prompt_expansion_mode: "balanced" }, 5 * 0.05],
  ["minimax/h3-max-turbo/reference-to-video", "seconds", 0.05, { prompt: "a fox", resolution: "480P", duration: 10 }, 10 * 0.05],
  ["minimax/h3-max-turbo/reference-to-video", "seconds", 0.05, { prompt: "a fox", resolution: "1080P", duration: 15 }, 15 * 0.08],
];

for (const [endpoint, unit, unitPrice, input, want] of perSecond) {
  test(`${endpoint} ${JSON.stringify(input)} is held at $${usd(want)}`, async () => {
    const { falQuote, falPricedBy } = await load();
    const quote = await falQuote(endpoint, input, { unit, unitPrice });
    assert.ok("usd" in quote, JSON.stringify(quote));
    assert.ok(near(quote.usd, want) && quote.usd >= usd(want) - 1e-9, `${quote.usd} against ${want}: ${quote.words}`);
    assert.deepEqual(falPricedBy(endpoint), { length: "the most its input lets it cost" });
  });
}

const SEEDANCE_FRAME = (side) => Math.ceil((side * side * 21) / 9);
const seedance = (side, seconds, rate) => Math.ceil(Math.round((Math.ceil((SEEDANCE_FRAME(side) * seconds * 24) / 1024) / 1000) * rate * 1e9) / 1e3) / 1e6;
/** 2.6 and 2.5 flash: a video of s seconds is 24 s + 1 frames. */
const seedanceFrames = (side, seconds, rate) => seedance(side, (seconds * 24 + 1) / 24, rate);
const tokens = [
  ["bytedance/seedance-2.0/fast/text-to-video", 0.0112, { prompt: "a fox" }, seedance(720, 15, 0.0112)],
  ["bytedance/seedance-2.0/fast/image-to-video", 0.0112, { prompt: "a fox", image_url: A, duration: "auto", resolution: "480p" }, seedance(480, 15, 0.0112)],
  ["bytedance/seedance-2.0/fast/reference-to-video", 0.0112, { prompt: "a fox", image_urls: [A] }, seedance(720, 15, 0.0112)],
  ["bytedance/seedance-2.0/mini/text-to-video", 0.007, { prompt: "a fox" }, seedance(720, 15, 0.007)],
  ["bytedance/seedance-2.0/mini/image-to-video", 0.007, { prompt: "a fox", image_url: A }, seedance(720, 15, 0.007)],
  ["bytedance/seedance-2.0/mini/reference-to-video", 0.007, { prompt: "a fox" }, seedance(720, 15, 0.007)],
  ["bytedance/seedance-2.0/us/text-to-video", 0.014, { prompt: "a fox", resolution: "1080p" }, seedance(1080, 15, 0.0154)],
  ["bytedance/seedance-2.0/us/image-to-video", 0.014, { prompt: "a fox", image_url: A }, seedance(720, 15, 0.014)],
  ["bytedance/seedance-2.0/us/reference-to-video", 0.014, { prompt: "a fox", resolution: "4k" }, seedance(2160, 15, 0.008)],
  ["bytedance/seedance-2.5/flash/text-to-video", 0.014, { prompt: "a fox" }, seedanceFrames(720, 30, 0.014)],
  ["bytedance/seedance-2.5/flash/image-to-video", 0.014, { image_url: A }, seedanceFrames(720, 30, 0.014)],
  ["bytedance/seedance-2.5/flash/reference-to-video", 0.014, {}, seedanceFrames(720, 30, 0.014)],
  ["bytedance/seedance-2.5/us/text-to-video", 0.0214, { prompt: "a fox", duration: "auto", resolution: "1080p" }, seedance(1080, 30, 0.0234)],
  ["bytedance/seedance-2.5/us/image-to-video", 0.0214, { image_url: A }, seedance(720, 30, 0.0214)],
  ["bytedance/seedance-2.5/us/reference-to-video", 0.0214, {}, seedance(720, 30, 0.0214)],
];
for (const [endpoint, unitPrice, input, want] of tokens) {
  test(`${endpoint} ${JSON.stringify(input)}, its duration left to the model, is held at the longest it takes, $${want}, estimated, and charged that estimate with no cost stated`, async () => {
    const { falQuote, falMeter } = await load();
    const quote = await falQuote(endpoint, input, { unit: "1000 tokens", unitPrice });
    assert.ok("usd" in quote, JSON.stringify(quote));
    assert.equal(quote.usd, want, quote.words);
    assert.ok(quote.words.startsWith("estimated: "), quote.words);
    const metered = await falMeter().quote("run_model", { endpoint_id: endpoint, input }, pricing(unitPrice, "1000 tokens"), signal);
    assert.equal(metered.holdUsd, want);
    // fal reports no usage, and a video's stated length is never read as its tokens: it is charged its estimate, its hold,
    // which a cost fal states lowers ($0 included) and never raises.
    assert.equal(metered.chargeOf(done({ video: { url: V, duration: 5 }, seed: 1 })), want, "fal reports no usage: its estimate");
    assert.equal(metered.chargeOf(done({ video: { url: V, duration: 5 }, usage: { cost: 0.42 } })), 0.42, "a cost fal states lowers it");
    assert.equal(metered.chargeOf(done({ video: { url: V, duration: 5 }, usage: { cost: 0 } })), 0, "a $0 fal states, as stated");
    assert.equal(metered.chargeOf(done({ video: { url: V, duration: 5 }, usage: { cost: want + 1 } })), want, "a cost above the estimate: never raised past it");
  });
}

test("a job whose length the model picked is booked at the length its output states, up to its hold, and at its hold when it states none", async () => {
  const { falMeter } = await load();
  // LTX 2.5 fast at 1080p, "auto": held at 20 s ($2.60); its output states an 8.04 s video, booked at 9 whole seconds.
  const ltx = await falMeter().quote("run_model", { endpoint_id: "lightricks/ltx-2.5/text-to-video/fast", input: { prompt: "a fox" } }, pricing(0.01, "units"), signal);
  assert.ok(near(ltx.holdUsd, 2.6), String(ltx.holdUsd));
  assert.ok(near(ltx.chargeOf(done({ video: { url: V, duration: 8.04, fps: 25, num_frames: 201 } })), 9 * 0.13));
  assert.ok(near(ltx.chargeOf(done({ video: { url: V } })), 2.6), "no length stated: charged its estimate, its hold");
  assert.ok(near(ltx.chargeOf(done({ video: { url: V, duration: 40 } })), 2.6), "never over its hold");
  // FLUX 3 at 720p, left out: held at 20 s at $0.17; an output stating 6 s is booked at 6 s.
  const flux = await falMeter().quote("run_model", { endpoint_id: "blackforestlabs/flux-3/text-to-video", input: { prompt: "a fox" } }, pricing(0.085, "seconds"), signal);
  assert.ok(near(flux.holdUsd, 3.4), String(flux.holdUsd));
  assert.ok(near(flux.chargeOf(done({ video: { url: V, duration: 6 } })), 6 * 0.17));
  assert.ok(near(flux.chargeOf(done({ video: { url: V } })), 3.4));
  // A length the job names is exact and booked at its hold, whatever its output states.
  const named = await falMeter().quote("run_model", { endpoint_id: "blackforestlabs/flux-3/text-to-video", input: { prompt: "a fox", duration: 10 } }, pricing(0.085, "seconds"), signal);
  assert.ok(near(named.holdUsd, 1.7), String(named.holdUsd));
  assert.ok(near(named.chargeOf(done({ video: { url: V, duration: 6 } })), 1.7));
  // ElevenLabs v3, left out: held at 30 s, booked at its audio's 4.2 s as 5.
  const sfx = await falMeter().quote("run_model", { endpoint_id: "elevenlabs/sound-effects/v3", input: { text: "a door" } }, pricing(0.002, "seconds"), signal);
  assert.ok(near(sfx.holdUsd, 0.06), String(sfx.holdUsd));
  assert.ok(near(sfx.chargeOf(done({ audio: { url: S, duration: 4.2 } })), 0.01));
});

const refused = [
  ["google/gemini-omni-flash/v1.2/reference-to-video", "seconds", 0.0273, { prompt: "a fox" }, /thought output tokens/],
  ["google/gemini-omni-flash/v1.2/text-to-video", "seconds", 0.0273, { prompt: "a fox", duration: 16 }, /duration 16/],
  ["google/gemini-omni-flash/v1.2/text-to-video", "seconds", 0.0273, { prompt: "a fox", resolution: "2k" }, /resolution "2k"/],
  ["blackforestlabs/flux-3/text-to-video", "seconds", 0.085, { prompt: "a fox", duration: 21 }, /duration 21/],
  ["blackforestlabs/flux-3.1/fast/text-to-video", "seconds", 0.1, { prompt: "a fox", resolution: "4k" }, /resolution "4k"/],
  ["lightricks/ltx-2.5/text-to-video/pro", "units", 0.01, { prompt: "a fox", duration: 12 }, /duration 12/],
  ["fal-ai/elevenlabs/sound-effects/v2", "seconds", 0.002, { text: "a door", duration_seconds: 23 }, /duration_seconds 23/],
  ["bytedance/seedance-2.0/fast/text-to-video", "1000 tokens", 0.0112, { prompt: "a fox", duration: "16" }, /from 4 to 15/],
  ["bytedance/seedance-2.0/fast/reference-to-video", "1000 tokens", 0.0112, { prompt: "a fox", video_urls: [V] }, /video_urls/],
  ["minimax/h3-max/reference-to-video", "seconds", 0.05, { prompt: "a fox", reference_video_urls: [V] }, /reference_video_urls/],
  ["minimax/h3-max/reference-to-video", "seconds", 0.05, { prompt: "a fox", reference_audio_urls: [S] }, /reference_audio_urls/],
  ["minimax/h3-max/reference-to-video", "seconds", 0.05, { prompt: "a fox", reference_conditions: [{ type: "image", url: A }] }, /reference_conditions/],
  ["minimax/h3-max/reference-to-video", "seconds", 0.05, { prompt: "a fox", image_url: A }, /image_url/],
  ["minimax/h3-max/reference-to-video", "seconds", 0.05, { prompt: "a fox", target_audio_url: S }, /target_audio_url/],
  ["minimax/h3-max/reference-to-video", "seconds", 0.05, { prompt: "a fox", reference_image_urls: Array(10).fill(A) }, /reference_image_urls/],
  ["minimax/h3-max/reference-to-video", "seconds", 0.05, { prompt: "a fox", duration: 16 }, /duration 16/],
  ["minimax/h3-max/reference-to-video", "seconds", 0.05, { prompt: "a fox", resolution: "2K" }, /resolution "2K"/],
  ["minimax/h3-max-turbo/reference-to-video", "seconds", 0.05, { prompt: "a fox", reference_image_urls: [A] }, /reference_image_urls/],
];
for (const [endpoint, unit, unitPrice, input, why] of refused) {
  test(`${endpoint} ${JSON.stringify(input)} is refused unsent`, async () => {
    const { falQuote } = await load();
    const quote = await falQuote(endpoint, input, { unit, unitPrice });
    assert.ok("unpriceable" in quote, JSON.stringify(quote));
    assert.match(quote.unpriceable, why);
  });
}

test("Gemini Omni Flash v1.2 reference-to-video has no bound: refused whatever it asks, and decided by no table", async () => {
  const { falRateDecided, falPricedBy } = await load();
  assert.equal(falRateDecided("google/gemini-omni-flash/v1.2/reference-to-video"), false);
  assert.equal(falPricedBy("google/gemini-omni-flash/v1.2/reference-to-video"), undefined);
});
