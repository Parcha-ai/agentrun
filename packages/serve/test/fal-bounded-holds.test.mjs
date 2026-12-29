// Seedance 2.0 and 2.5 (per 1,000 tokens of output video) are held at their bound: the widest frame at their resolution,
// for the duration named or the longest they take ("auto": see fal-auto-duration.test.mjs). The tokens fal bills follow
// the frame it renders, which no input states, so even a named duration's hold is an estimate: charged at it, lowered once
// to the cost fal states ($0 included). Nano Banana 3 reports usage.cost in its output and is booked at it. get_pricing
// is faked; no live fal call.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const load = () => import("../dist/fal-price.js");
const text = (body) => ({ content: [{ type: "text", text: JSON.stringify(body) }] });
const signal = new AbortController().signal;
const pricing = (unitPrice, unit) => async (tool, args) => {
  assert.equal(tool, "get_pricing");
  return { structuredContent: { prices: [{ endpoint_id: args.endpoint_id, unit, unit_price: unitPrice, currency: "USD" }] } };
};
const TOKENS = { unit: "1000 tokens" };

// The duration cannot be priced before the send. Only the reported count and
// the settings that actually left can replace the reservation.
async function reportedSeconds(endpoint_id, settings, unit = "seconds", base = 0.07) {
  const { falMeter } = await load();
  const input = { duration: "abc", ...settings };
  return falMeter({ lengths: {} }).quote("run_model", { endpoint_id, input }, pricing(base, unit), signal);
}
const done = (result, units = 5) => text({ status: "completed", request_id: "req", billable_units: units, result });

test("a bounded rate applies only to reported seconds and never replaces the provider's cost", async () => {
  const endpoint = "fal-ai/kling-video/v2.6/pro/text-to-video";
  const q = await reportedSeconds(endpoint, {});
  assert.equal(q.chargeOf(done({ usage: { cost: 1.125 } })), 1.125);
  assert.equal(q.chargeOf(done({ usage: { cost: "bad" } })), null);
  assert.equal(q.chargeOf(done({}, "5")), null);
  assert.equal(q.chargeOf(done({}, null)), null);
  assert.equal(q.chargeOf(done({})), 0.7);
  assert.equal((await reportedSeconds(endpoint, {}, "seconds", 0.14)).chargeOf(done({})), 1.4);
  assert.equal((await reportedSeconds(endpoint, { generate_audio: false }, "seconds", 0.035)).chargeOf(done({})), 0.35);
  for (const unit of ["minutes", "units", "5 seconds"]) {
    assert.equal((await reportedSeconds(endpoint, {}, unit)).chargeOf(done({})), null, unit);
  }
  for (const generate_audio of ["true", null, 1]) {
    assert.equal((await reportedSeconds(endpoint, { generate_audio })).chargeOf(done({})), null);
  }
});

test("the reported rate follows every setting and leaves unmeasured reference charges unknown", async () => {
  const video = (input) => reportedSeconds("pixverse/v6/max/text-to-video", input, "seconds", 0.009);
  assert.equal((await video({})).chargeOf(done({})), 0.495);
  assert.equal((await video({ resolution: "1080p", generate_audio_switch: true })).chargeOf(done({})), 1.26);
  assert.equal((await video({ resolution: "auto" })).chargeOf(done({})), null);
  const reference = (input) => reportedSeconds("alibaba/happy-wan/reference-to-video", input, "seconds", 0.05);
  assert.equal((await reference({})).chargeOf(done({})), 1);
  assert.equal((await reference({ reference_video_urls: ["https://example.com/reference.mp4"] })).chargeOf(done({})), null);
});

test("billable units alone cannot price an unsafe setting, a composite fee or a different billing unit", async () => {
  const { RATE_TABLES } = await import("../dist/fal-rate-tables.js");
  for (const table of RATE_TABLES) {
    if (!(table.fixed_usd || table.per_length || table.extras.length || table.unit !== "seconds" ||
      table.per !== "second" || table.seconds.field !== "duration" || table.seconds.least ||
      new Set(Object.values(table.rates)).size < 2)) continue;
    const q = await reportedSeconds(table.id, {}, table.unit, table.base);
    assert.equal(q.unitUsd, undefined, table.id);
  }
  const endpoint = "fal-ai/kling-video/v2.6/pro/image-to-video";
  for (const settings of [{ generate_audio: false, voice_ids: ["voice"] }, { voice_ids: "voice" }]) {
    assert.equal((await reportedSeconds(endpoint, settings)).chargeOf(done({})), null);
  }
});
// The most a Seedance job's frame holds at a resolution: its short side squared times 21/9.
const frame = (side) => Math.ceil((side * side * 21) / 9);
const seedance = (side, seconds, rate) => Math.ceil(Math.round((Math.ceil((frame(side) * seconds * 24) / 1024) / 1000) * rate * 1e9) / 1e3) / 1e6;

const S20 = "bytedance/seedance-2.0";
const S25 = "bytedance/seedance-2.5";
const held = [
  [`${S20}/fast/text-to-video`, { prompt: "a fox", duration: "5" }, 0.0112, seedance(720, 5, 0.0112)],
  // The resolution the job names, or 720p, its default; the duration it names, up to 15 s on 2.0 and 30 s on 2.5.
  [`${S20}/fast/image-to-video`, { prompt: "a fox", image_url: "https://v3.fal.media/files/a.png", duration: "15" }, 0.0112, seedance(720, 15, 0.0112)],
  // Seedance 2.0 mini at its page's $0.007 per 1,000 tokens.
  [`${S20}/mini/text-to-video`, { prompt: "a fox", duration: "6", resolution: "480p" }, 0.007, seedance(480, 6, 0.007)],
  [`${S20}/mini/reference-to-video`, { prompt: "a fox", image_urls: ["https://v3.fal.media/files/a.png"], duration: 8 }, 0.007, seedance(720, 8, 0.007)],
  // The US endpoints' rate is by resolution: $0.0154 per 1,000 tokens at 1080p, $0.008 at 4k.
  [`${S20}/us/text-to-video`, { prompt: "a fox", duration: "10", resolution: "1080p" }, 0.014, seedance(1080, 10, 0.0154)],
  [`${S20}/us/reference-to-video`, { prompt: "a fox", duration: "15", resolution: "4k" }, 0.014, seedance(2160, 15, 0.008)],
  [`${S25}/flash/text-to-video`, { prompt: "a fox", duration: 30 }, 0.014, seedance(720, 30, 0.014)],
  [`${S25}/us/image-to-video`, { image_url: "https://v3.fal.media/files/a.png", duration: "12", resolution: "1080p" }, 0.0214, seedance(1080, 12, 0.0234)],
  [`${S25}/us/text-to-video`, { prompt: "a fox", duration: "4", draft: false }, 0.0214, seedance(720, 4, 0.0214)],
];

for (const [endpoint, input, unitPrice, usd] of held) {
  test(`${endpoint} ${JSON.stringify(input)} is held at its bound, $${usd}, an estimate: charged at it, lowered to a stated cost`, async () => {
    const { falQuote, falMeter } = await load();
    const quote = await falQuote(endpoint, input, { ...TOKENS, unitPrice });
    assert.ok("usd" in quote, JSON.stringify(quote));
    assert.equal(quote.usd, usd, quote.words);
    const metered = await falMeter().quote("run_model", { endpoint_id: endpoint, input }, pricing(unitPrice, TOKENS.unit), signal);
    assert.equal(metered.unpriceable, undefined, metered.unpriceable);
    assert.equal(metered.holdUsd, usd);
    const done = text({ request_id: "00000000-0000-4000-8000-0000000000b1", status: "completed", result: { video: { url: "https://v3.fal.media/files/out.mp4" }, seed: 1 } });
    assert.match(quote.words, /^estimated:/);
    assert.equal(metered.estimatedLengths, 1);
    assert.equal(metered.chargeOf(done), usd, "no cost stated: charged its estimate");
    const stated = (cost) => text({ request_id: "00000000-0000-4000-8000-0000000000b1", status: "completed", result: { video: { url: "https://v3.fal.media/files/out.mp4" }, seed: 1, usage: { cost } } });
    assert.equal(metered.chargeOf(stated(0)), 0, "a stated $0 lowers it");
    assert.equal(metered.chargeOf(stated(0.01)), 0.01, "a stated cost lowers it");
    assert.equal(metered.chargeOf(stated(usd + 1)), usd, "a stated cost over it: never raised");
  });
}

test("a Seedance job is held at the model page's rate when get_pricing states less, and scaled up when it states more", async () => {
  const { falQuote } = await load();
  const input = { prompt: "a fox", duration: "5" };
  const lower = await falQuote(`${S20}/fast/text-to-video`, input, { ...TOKENS, unitPrice: 0.005 });
  assert.equal(lower.usd, seedance(720, 5, 0.0112), lower.words);
  const higher = await falQuote(`${S20}/fast/text-to-video`, input, { ...TOKENS, unitPrice: 0.0224 });
  assert.equal(higher.usd, seedance(720, 5, 0.0224), higher.words);
});

const refused = [
  [`${S20}/fast/reference-to-video`, { prompt: "a fox", video_urls: ["https://v3.fal.media/files/v.mp4"] }, /video_urls/],
  [`${S25}/us/text-to-video`, { prompt: "a fox", duration: "5", draft: true }, /draft true/],
  [`${S20}/fast/text-to-video`, { prompt: "a fox", duration: "3" }, /duration "3"/],
  [`${S20}/fast/text-to-video`, { prompt: "a fox", duration: "16" }, /from 4 to 15/],
  [`${S20}/fast/text-to-video`, { prompt: "a fox", duration: "5", resolution: "1080p" }, /resolution "1080p"/],
  // draft/complete completes a draft of a length its input does not name.
  [`${S25}/us/draft/complete`, { draft_id: "d1" }, /can't count|not decided|no rule/],
];
for (const [endpoint, input, why] of refused) {
  test(`${endpoint} ${JSON.stringify(input)} is refused unsent: no bound`, async () => {
    const { falQuote } = await load();
    const quote = await falQuote(endpoint, input, { ...TOKENS, unitPrice: 0.0112 });
    assert.ok("unpriceable" in quote, JSON.stringify(quote));
    assert.match(quote.unpriceable, why);
  });
}

test("a bounded endpoint that get_pricing states in another unit is refused: its bound was decided per 1000 tokens", async () => {
  const { falQuote } = await load();
  const quote = await falQuote(`${S20}/fast/text-to-video`, { prompt: "a fox", duration: "5" }, { unit: "seconds", unitPrice: 0.3 });
  assert.match(quote.unpriceable, /decided per 1000 tokens/);
});

test("the table names every bounded endpoint in its unit and base, for the daily check", async () => {
  const { falTable, decidedRates } = await load();
  const bounded = falTable().endpoints.filter((entry) => entry.named.includes("BOUNDED"));
  // The rate tables, 17 Seedance endpoints, smart-resize (a hand bound, per image), 10 Ideogram endpoints (fal-ideogram.test.mjs), 4 Vidu endpoints
  // (fal-vidu.test.mjs), 10 talking heads, lip-syncs and subtitles (fal-avatar.test.mjs), 3 LTX 2.5 and H3 Max
  // endpoints billed by their media's length (fal-ltx-minimax.test.mjs), and Gemini Omni Flash's 4, Recast Pro and Happy
  // Horse video-edit (fal-google.test.mjs, fal-video-edit-bounds.test.mjs), H3 Max and H3 Max Turbo reference-to-video
  // (fal-auto-duration.test.mjs), and 50 billed per megapixel or processed megapixel of an output sized from their
  // input image (fal-input-image-size.test.mjs), and 12 billed by the length of an audio they are given
  // (fal-audio-length.test.mjs), and FramePack's 3 (fal-framepack.test.mjs), and 10 image models fal states in its
  // generic units: Ideogram v4 tiling's 2, GPT Image 2.5's 2 text-to-image, GPT Image 2.6 Sunburst's text-to-image, MAI
  // Image 2.7's 2, Moondream 3 segment, Bria upscale exact and Kandinsky image-sr (fal-unit-images.test.mjs).
  assert.equal(bounded.length, 429);
  assert.deepEqual(new Set(bounded.map((entry) => entry.units.join())), new Set(["1000 tokens", "units", "videos", "video segments", "credits", "seconds", "minutes", "images", "megapixels", "processed megapixels"]));
  for (const path of ["image-to-video", "reference-to-video"]) {
    const entry = bounded.find((row) => row.endpoint === `${S25}/${path}`);
    assert.deepEqual(entry.units, ["1000 tokens"]);
    assert.equal(entry.base, 0.0214);
  }
  assert.equal(bounded.find((entry) => entry.endpoint === `${S25}/us/text-to-video`).base, 0.0214);
  assert.equal(bounded.find((entry) => entry.endpoint === "kling/v4/text-to-image").base, 1);
  assert.equal(bounded.find((entry) => entry.endpoint === "fal-ai/recast-pro").base, 0.05);
  assert.equal(bounded.find((entry) => entry.endpoint === "alibaba/happy-horse/video-edit").base, 0.14);
  assert.equal(decidedRates().bounded.length, 429);
});

test("an endpoint with no bound (NO_BOUND) is in no other table: one refusal, and nothing holds it", async () => {
  const { falTable, falRateDecided } = await load();
  const none = falTable().endpoints.filter((entry) => entry.named.includes("NO_BOUND"));
  // 9 video enhancers (fal-upscale-video.test.mjs), 7 LTX 2.5 and H3 Max endpoints (fal-ltx-minimax.test.mjs), Gemini
  // Omni Flash v1.2 reference-to-video (fal-auto-duration.test.mjs), the 2 OpenRouter video routers
  // (fal-sessions.test.mjs), FILM, RIFE and DWPose, billed per compute second (fal-framepack.test.mjs), and 21 image
  // models: GPT Image 2's 2, GPT Image 2.6's 3 and MiniMax H3 Image's 4, billed by tokens no input caps, GPT Image 2.5's
  // 2 edits, by reference-image tokens no page bounds, Topaz's 8 and MAI Image 2.7's 2 edits, billed by an input image's
  // size (fal-unit-images.test.mjs).
  assert.equal(none.length, 43);
  for (const entry of none) {
    assert.deepEqual(entry.named, ["NO_BOUND"], entry.endpoint);
    assert.equal(falRateDecided(entry.endpoint), false, entry.endpoint);
  }
});

// The models priced from a rate table (fal-rate-tables.ts): each setting at the value the job names, else its OpenAPI
// default, else (none stated) its dearest; times its count or length; plus what it bills for its inputs. The expected
// figures were worked out apart from this code, from each model's page: for a job naming only its required fields (null:
// refused, its price is left to what the job makes) and for the dearest job it allows. None reports a cost, so each job
// is booked at its hold.
const UNITS = { unit: "units", unitPrice: 1 };
const usd = (n) => Math.round(n * 1e6) / 1e6;
const A = "https://v3.fal.media/files/a.png";
const expected = JSON.parse(readFileSync(new URL("./fixtures/fal-rate-expect.json", import.meta.url), "utf8"));

test("every rate-table model is held at its expected price for a typical and for its dearest job", async () => {
  const { falQuote, decidedRates } = await load();
  const { RATE_TABLES } = await import("../dist/fal-rate-tables.js");
  assert.equal(expected.length, RATE_TABLES.length);
  assert.equal(new Set(decidedRates().bounded).size, 17 + 1 + 10 + 4 + 10 + 3 + 6 + 2 + 3 + 50 + 12 + 10 + RATE_TABLES.length);
  const wrong = [];
  for (const row of expected) {
    const table = RATE_TABLES.find((one) => one.id === row.id);
    const price = { unit: table.unit, unitPrice: table.base };
    for (const [which, input, want] of [["typical", row.typical, row.typical_usd], ["worst", row.worst, row.worst_usd]]) {
      const quote = await falQuote(row.id, input, price);
      const got = "usd" in quote ? quote.usd : null;
      if (want === null ? got !== null : got === null || Math.abs(got - want) > 1e-6) wrong.push(`${row.id} ${which}: ${got} (${quote.words ?? quote.unpriceable}), want ${want}`);
    }
  }
  assert.deepEqual(wrong, []);
});

// Held over 1.5x the page's price on purpose. Wan 2.2 A14B: its pages bill video seconds at 16 frames, and a job
// interpolates one frame between each pair by default; the page does not say whether fal bills only the frames it
// generates, so the interpolated ones are held too (2x at the default) as the most the job can cost.
const NOTED = ["fal-ai/wan/v2.2-a14b/image-to-video", "fal-ai/wan/v2.2-a14b/text-to-video", "fal-ai/wan/v2.2-a14b/video-to-video", "fal-ai/wan/v2.2-a14b/image-to-video/lora", "fal-ai/wan/v2.2-a14b/text-to-video/lora"];

test("a typical job is held at no more than 1.5x fal's list price for it, but for the noted rows", async () => {
  const over = expected.filter((row) => row.typical_usd !== null && row.fal_list_usd && row.typical_usd > 1.5 * row.fal_list_usd).map((row) => row.id);
  assert.deepEqual(over.toSorted(), NOTED.toSorted());
});

test("a Wan 2.2 A14B job is held for the frames it interpolates too", async () => {
  const { falQuote } = await load();
  const price = { unit: "seconds", unitPrice: 0.08 };
  const usdOf = async (input) => (await falQuote("fal-ai/wan/v2.2-a14b/text-to-video", { prompt: "a fox", ...input }, price)).usd;
  assert.equal(usd(await usdOf({ num_interpolated_frames: 0 })), 0.405);
  assert.equal(usd(await usdOf({})), 0.81);
  assert.equal(usd(await usdOf({ num_frames: 161, num_interpolated_frames: 4 })), 4.025);
  const refused = await falQuote("fal-ai/wan/v2.2-a14b/text-to-video", { prompt: "a fox", num_interpolated_frames: 5 }, price);
  assert.equal("usd" in refused, false);
});

const unitsHeld = [
  ["alibaba/qwen-image-3/text-to-image", { prompt: "a fox", image_size: "square_hd", num_images: 3 }, 0.12],
  ["xai/grok-imagine-image/v2.0/edit", { prompt: "a fox", image_urls: [A, A], num_images: 2 }, null],
  ["fal-ai/vidu/q4/reference-to-video", { prompt: "a fox", duration: 16 }, null],
  ["fal-ai/minimax/hailuo-2.3/standard/image-to-video", { prompt: "a fox", image_url: A, duration: "10" }, 0.56],
  ["fal-ai/motion-to-code/glsl", { prompt: "a fox", duration: 2 }, 1.5],
  // Priced by whether the job gives a field at all: a song from its own lyrics, a high SVG with no reference image, and
  // style references, billed once per image however many there are.
  ["mureka/v9/generate/song", { lyrics: "la la la" }, 0.045],
  ["mureka/v9/generate/song", { prompt: "a fox", lyrics: "" }, 0.3],
  ["ideogram/vector/text-to-vector", { prompt: "a fox", quality: "high", num_images: 2 }, 0.4],
  ["ideogram/vector/text-to-vector", { prompt: "a fox", quality: "high", num_images: 2, image_urls: [A] }, 0.64],
  ["krea/v2/medium/text-to-image", { prompt: "a fox", image_style_references: [A, A, A] }, 0.035],
  ["krea/v2/medium/turbo/image-to-image", { prompt: "a fox", image_url: A, image_style_references: [A, A] }, 0.0175],
  // Each song a job asks for is billed, with its own lyrics or from a prompt alone.
  ["mureka/v9/generate/song", { lyrics: "la la la", num_outputs: 3 }, 0.135],
  ["mureka/v8/song/remix", { prompt: "a fox", lyrics: "la la la", num_outputs: 2 }, 0.4],
  ["mureka/v9.6/generate/song", { prompt: "a fox", num_outputs: 2 }, 1],
  ["mureka/v9.6/generate/song", { lyrics: "la la la", num_outputs: 2 }, 0.3],
  ["mureka/v9.6/generate/song/stream", { prompt: "a fox" }, 0.5],
  ["mureka/v9.6/generate/instrumental", { prompt: "a fox", num_outputs: 3 }, 0.45],
  // Its "auto" is medium for an edit; the input image is $0.01.
  ["xai/grok-imagine-image/v2.0/edit", { prompt: "a fox", image_urls: [A], quality: "auto", resolution: "2k" }, 0.09],
  // A size given as { width, height } is priced by its pixels, at the tier its page states for that area.
  ["bytedance/seedream/v5.5/text-to-image", { prompt: "a fox", image_size: { width: 3840, height: 2160 }, num_images: 2 }, 0.237],
  ["bytedance/seedream/v5.5/text-to-image", { prompt: "a fox", image_size: { width: 1600, height: 1600 } }, 0.03],
  ["bytedance/seedream/v5.5/edit", { prompt: "a fox", image_urls: [A, A], image_size: { width: 2048, height: 2048 } }, 0.0765],
  ["bytedance/seedream/v5/pro/text-to-image", { prompt: "a fox", image_size: { width: 1536, height: 1536 }, num_images: 2 }, 0.135],
];
for (const [endpoint, input, want] of unitsHeld) {
  test(`${endpoint} ${JSON.stringify(input)} is held at the settings it names and booked at that hold`, async () => {
    const { falQuote, falMeter } = await load();
    const quote = await falQuote(endpoint, input, UNITS);
    assert.ok("usd" in quote, JSON.stringify(quote));
    if (want !== null) assert.equal(quote.usd, usd(want), quote.words);
    const metered = await falMeter().quote("run_model", { endpoint_id: endpoint, input }, pricing(1, "units"), signal);
    assert.equal(metered.chargeOf(text({ request_id: "00000000-0000-4000-8000-0000000000b3", status: "completed", result: { video: { url: A } } })), quote.usd, "booked at its hold");
  });
}

// HappyWan Prime: fal bills it per second at a rate for each resolution, while get_pricing states one ($0.05). A job is
// held at its resolution (1080p, its default) for its duration (5 s, its default); one that hands its length to the
// model (duration null) or sends reference videos, whose seconds fal also bills, is refused.
test("a HappyWan Prime job is held per second at the resolution it names, and refused when its length is the model's", async () => {
  const { falQuote, falPricedBy } = await load();
  const id = "alibaba/happy-wan/us/prime/reference-to-video";
  const seconds = { unit: "seconds", unitPrice: 0.05 };
  const at = async (input) => falQuote(id, { prompt: "a fox", ...input }, seconds);
  assert.equal((await at({ duration: 5 })).usd, 1.4);
  assert.equal((await at({ duration: 5, resolution: "720p", reference_image_urls: [A] })).usd, 0.7);
  assert.equal((await at({})).usd, 1.4);
  assert.equal((await at({ duration: 45, resolution: "480p" })).usd, 3.06);
  assert.match((await at({ duration: null })).unpriceable ?? "", /null lets the model choose/);
  assert.match((await at({ duration: 5, reference_video_urls: ["https://v3.fal.media/files/v.mp4"] })).unpriceable ?? "", /reference video's seconds/);
  assert.match((await at({ duration: 46 })).unpriceable ?? "", /from 2 to 45/);
  assert.equal((await falQuote("alibaba/happy-wan/text-to-video", { prompt: "a fox", duration: 10, resolution: "720p" }, seconds)).usd, 1);
  assert.deepEqual(falPricedBy(id), { length: "the most its input lets it cost" });
});

test("Happy Wan Prime is held at its 4K and 4K HDR rates, and HDR below 4K, which its schema refuses, has no price", async () => {
  const { falQuote } = await load();
  for (const kind of ["text", "image", "reference"]) {
    const at = (input) => falQuote(`alibaba/happy-wan/prime/${kind}-to-video`, { prompt: "a fox", duration: 5, ...(kind === "image" && { image_url: A }), ...input }, { unit: "seconds", unitPrice: 0.05 });
    assert.equal((await at({ resolution: "4k" })).usd, 2.55);
    assert.equal((await at({ resolution: "4k", hdr: true })).usd, 2.95);
    assert.equal((await at({ resolution: "1080p", hdr: false })).usd, 1.4);
    assert.match((await at({ hdr: true })).unpriceable ?? "", /settings together/);
    assert.match((await at({ resolution: "4k", hdr: "yes" })).unpriceable ?? "", /hdr "yes"/);
  }
});

test("Veo 3.1 Fast from references is held at $0.30 a second at 4K without audio and $0.35 with it", async () => {
  const { falQuote } = await load();
  const at = async (input) => usd((await falQuote("fal-ai/veo3.1/fast/reference-to-video", { prompt: "a fox", image_urls: [A], ...input }, { unit: "seconds", unitPrice: 0.15 })).usd);
  assert.ok(Math.abs(await at({ resolution: "4k", generate_audio: false }) - 2.4) < 1e-5);
  assert.ok(Math.abs(await at({ resolution: "4k" }) - 2.8) < 1e-5);
  assert.ok(Math.abs(await at({ resolution: "1080p" }) - 1.2) < 1e-5);
});

test("Kandinsky 6 Pro with no upscale_factor is held without an upscale, as its schema leaves it", async () => {
  const { falQuote } = await load();
  assert.equal((await falQuote("fal-ai/kandinsky6-pro/text-to-video", { prompt: "a fox" }, UNITS)).usd, 1.35);
  assert.equal((await falQuote("fal-ai/kandinsky6-pro/text-to-video", { prompt: "a fox", upscale_factor: 4 }, UNITS)).usd, 1.910001);
});

test("a model whose price fal states in full is held at that price, not scaled up from an older one", async () => {
  const { falQuote } = await load();
  const at = async (endpoint, input, unitPrice, unit = "units") => usd((await falQuote(endpoint, input, { unit, unitPrice })).usd);
  assert.equal(await at("fal-ai/kandinsky6-pro/image-to-video", { prompt: "a fox", image_url: A }, 1.4), 1.4);
  assert.equal(await at("fal-ai/kandinsky6-pro/text-to-video", { prompt: "a fox" }, 1.35), 1.35);
  assert.equal(await at("fal-ai/minimax/voice-clone", { audio_url: "https://v3.fal.media/files/a.mp3" }, 1.5), 1.8, "a clone and up to 1000 characters of preview");
  assert.equal(await at("pixelcut/looping-video", { image_url: A, duration: 5, resolution: "1080p" }, 0.04, "seconds"), 0.8);
});

test("a job is held at the resolution it names, not the dearest one", async () => {
  const { falQuote } = await load();
  const at = async (resolution) => (await falQuote("fal-ai/vidu/q4/image-to-video", { prompt: "a fox", image_url: A, duration: 5, resolution }, UNITS)).usd;
  const [low, high] = [await at("540p"), await at("4K")];
  assert.ok(low < high, `540p ${low}, 4K ${high}`);
});

const unitsRefused = [
  ["mureka/v9.5/generate/song", { prompt: "a fox", num_outputs: 4 }, /num_outputs 4/],
  ["mureka/v9.6/generate/song", { prompt: "a fox", num_outputs: 4 }, /num_outputs 4/],
  ["mureka/v9.6/generate/instrumental", { prompt: "a fox", num_outputs: 0 }, /num_outputs 0/],
  ["alibaba/qwen-image-3/text-to-image", { prompt: "a fox", num_images: 7 }, /num_images 7/],
  ["fal-ai/motion-to-code/glsl", { video_url: "https://v3.fal.media/files/v.mp4" }, /video_url/],
  ["fal-ai/minimax/hailuo-2.3/standard/text-to-video", { prompt: "a fox", duration: "8" }, /duration "8"/],
  ["fal-ai/vidu/q4/image-to-video", { prompt: "a fox", duration: 17 }, /duration 17/],
  ["kling/v4/image-to-image", { prompt: "a fox", elements: "x" }, /elements is not a list/],
  ["bytedance/seedream/v5/pro/text-to-image", { prompt: "a fox", image_size: { width: 2048, height: 2100 } }, /4300800 pixels, which fal's model page names no rate for/],
  ["bytedance/seedream/v5.5/text-to-image", { prompt: "a fox", image_size: { width: 512, height: 512 } }, /outside the 921600 to 8294400/],
  ["bytedance/seedream/v5.5/text-to-image", { prompt: "a fox", image_size: { width: 1600.5, height: 1600 } }, /not a whole width and height/],
];
for (const [endpoint, input, why] of unitsRefused) {
  test(`${endpoint} ${JSON.stringify(input)} is refused unsent: no bound`, async () => {
    const { falQuote } = await load();
    const quote = await falQuote(endpoint, input, UNITS);
    assert.match(quote.unpriceable ?? "", why, JSON.stringify(quote));
  });
}

// Nano Banana 3 reports fal's list-price cost of each request in its output's usage.cost.
const NB3 = "google/nano-banana-3";
const nb3 = { endpoint_id: NB3, input: { prompt: "a fox" } };
const nb3Done = (usage) => text({ request_id: "00000000-0000-4000-8000-0000000000b2", status: "completed", result: { images: [{ url: "https://v3.fal.media/files/a.png" }], ...(usage ? { usage } : {}) } });

test("a Nano Banana 3 job is booked at the usage.cost fal reports, under its hold", async () => {
  const { falMeter } = await load();
  const quote = await falMeter().quote("run_model", nb3, pricing(1, "units"), signal);
  assert.ok(quote.holdUsd > 0.05, `held at ${quote.holdUsd}`);
  assert.equal(quote.chargeOf(nb3Done({ input_tokens: 20, output_text_tokens: 300, output_image_tokens: 1120, cost: 0.042317 })), 0.042317);
});

test("a usage.cost is booked in USD as fal reports it, not times get_pricing's unit price", async () => {
  const { falMeter } = await load();
  const quote = await falMeter().quote("run_model", nb3, pricing(2, "units"), signal);
  assert.equal(quote.chargeOf(nb3Done({ cost: 0.042317 })), 0.042317);
});

test("a bounded job billed per second is booked at its hold, not its output's length at get_pricing's one rate", async () => {
  const { falMeter } = await load();
  const job = { endpoint_id: "alibaba/happy-wan/us/prime/reference-to-video", input: { prompt: "a fox", duration: 5 } };
  const quote = await falMeter().quote("run_model", job, pricing(0.05, "seconds"), signal);
  assert.equal(quote.holdUsd, 1.4);
  const done = text({ request_id: "00000000-0000-4000-8000-0000000000b4", status: "completed", result: { video: { url: "https://v3.fal.media/files/v.mp4", duration: 5 } } });
  assert.equal(quote.chargeOf(done), 1.4, "5 s at 1080p, not 5 s at $0.05");
});

test("a Nano Banana 3 job keeps its hold only when there is no valid cost", async () => {
  const { falMeter } = await load();
  const quote = await falMeter().quote("run_model", nb3, pricing(1, "units"), signal);
  assert.equal(quote.chargeOf(nb3Done()), quote.holdUsd, "no usage: the hold");
  assert.equal(quote.chargeOf(nb3Done({ cost: "0.01" })), quote.holdUsd, "a cost that is not a number: the hold");
  assert.equal(quote.chargeOf(nb3Done({ cost: 2 })), 2, "the full reported amount");
});

test("a bounded video model is offered in the catalog, priced by the most its input lets it cost", async () => {
  const { offerOf } = await import("../dist/fal-catalog.js");
  const { falPricedBy, BOUNDED_BY } = await load();
  assert.deepEqual(falPricedBy(`${S20}/fast/text-to-video`), { length: BOUNDED_BY });
  assert.deepEqual(offerOf({ id: `${S20}/fast/text-to-video`, name: "Seedance 2.0 Fast", category: "text-to-video" })?.priced_by, "length");
  assert.deepEqual(offerOf({ id: "fal-ai/vidu/q4/image-to-video", name: "Vidu Q4", category: "image-to-video" })?.priced_by, "length");
  assert.equal(offerOf({ id: `${S25}/us/draft/complete`, name: "Seedance 2.5 draft", category: "video-to-video" }), undefined, "no bound: not offered");
});
