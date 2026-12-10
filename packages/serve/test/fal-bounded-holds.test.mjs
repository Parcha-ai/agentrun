// A fal job billed in a unit no input counts exactly is held at a bounded maximum read from its input and booked at
// the cost fal reports for it, up to that maximum, or at the maximum when fal reports none. Seedance 2.0 and 2.5 (per
// 1,000 tokens of output video) are held at their bound and, reporting no usage, booked at it; Nano Banana 3 reports
// usage.cost in its output and is booked at it. get_pricing is faked; no live fal call.
import assert from "node:assert/strict";
import { test } from "node:test";

const load = () => import("../dist/fal-price.js");
const text = (body) => ({ content: [{ type: "text", text: JSON.stringify(body) }] });
const signal = new AbortController().signal;
const pricing = (unitPrice, unit) => async (tool, args) => {
  assert.equal(tool, "get_pricing");
  return { structuredContent: { prices: [{ endpoint_id: args.endpoint_id, unit, unit_price: unitPrice, currency: "USD" }] } };
};
const TOKENS = { unit: "1000 tokens" };
// The most a Seedance job's frame holds at a resolution: its short side squared times 21/9.
const frame = (side) => Math.ceil((side * side * 21) / 9);
const seedance = (side, seconds, rate) => Math.ceil(Math.round((Math.ceil((frame(side) * seconds * 24) / 1024) / 1000) * rate * 1e9) / 1e3) / 1e6;

const S20 = "bytedance/seedance-2.0";
const S25 = "bytedance/seedance-2.5";
const held = [
  [`${S20}/fast/text-to-video`, { prompt: "a fox", duration: "5" }, 0.0112, seedance(720, 5, 0.0112)],
  // "auto", or no duration, is held at the longest its OpenAPI allows: 15 s on 2.0, 30 s on 2.5.
  [`${S20}/fast/image-to-video`, { prompt: "a fox", image_url: "https://v3.fal.media/files/a.png" }, 0.0112, seedance(720, 15, 0.0112)],
  [`${S20}/mini/text-to-video`, { prompt: "a fox", duration: "auto", resolution: "480p" }, 0.0112, seedance(480, 15, 0.0112)],
  [`${S20}/mini/reference-to-video`, { prompt: "a fox", image_urls: ["https://v3.fal.media/files/a.png"], duration: 8 }, 0.007, seedance(720, 8, 0.007)],
  // The US endpoints' rate is by resolution: $0.0154 per 1,000 tokens at 1080p, $0.008 at 4k.
  [`${S20}/us/text-to-video`, { prompt: "a fox", duration: "10", resolution: "1080p" }, 0.014, seedance(1080, 10, 0.0154)],
  [`${S20}/us/reference-to-video`, { prompt: "a fox", duration: "15", resolution: "4k" }, 0.014, seedance(2160, 15, 0.008)],
  [`${S25}/flash/text-to-video`, { prompt: "a fox" }, 0.014, seedance(720, 30, 0.014)],
  [`${S25}/us/image-to-video`, { image_url: "https://v3.fal.media/files/a.png", duration: "12", resolution: "1080p" }, 0.0214, seedance(1080, 12, 0.0234)],
  [`${S25}/us/text-to-video`, { prompt: "a fox", duration: "4", draft: false }, 0.0214, seedance(720, 4, 0.0214)],
];

for (const [endpoint, input, unitPrice, usd] of held) {
  test(`${endpoint} ${JSON.stringify(input)} is held at its bound, $${usd}, and booked at it: fal reports no usage`, async () => {
    const { falQuote, falMeter } = await load();
    const quote = await falQuote(endpoint, input, { ...TOKENS, unitPrice });
    assert.ok("usd" in quote, JSON.stringify(quote));
    assert.equal(quote.usd, usd, quote.words);
    const metered = await falMeter().quote("run_model", { endpoint_id: endpoint, input }, pricing(unitPrice, TOKENS.unit), signal);
    assert.equal(metered.unpriceable, undefined, metered.unpriceable);
    assert.equal(metered.holdUsd, usd);
    const done = text({ request_id: "00000000-0000-4000-8000-0000000000b1", status: "completed", result: { video: { url: "https://v3.fal.media/files/out.mp4" }, seed: 1 } });
    assert.equal(metered.chargeOf(done), usd, "booked at its hold");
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
  [`${S25}/us/text-to-video`, { prompt: "a fox", draft: true }, /draft true/],
  [`${S20}/fast/text-to-video`, { prompt: "a fox", duration: "3" }, /duration "3"/],
  [`${S20}/fast/text-to-video`, { prompt: "a fox", duration: "16" }, /from 4 to 15/],
  [`${S20}/fast/text-to-video`, { prompt: "a fox", resolution: "1080p" }, /resolution "1080p"/],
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
  assert.equal(bounded.length, 82);
  assert.deepEqual(new Set(bounded.map((entry) => entry.units.join())), new Set(["1000 tokens", "units"]));
  assert.equal(bounded.find((entry) => entry.endpoint === `${S25}/us/text-to-video`).base, 0.0214);
  assert.equal(bounded.find((entry) => entry.endpoint === "kling/v4/text-to-image").base, 1);
  assert.equal(decidedRates().bounded.length, 82);
});

// fal's "units" ($1 each): each job held at the most its input lets it cost, at the highest tier of every other
// setting its model page prices. None of these reports a cost, so each books its hold.
const UNITS = { unit: "units", unitPrice: 1 };
const usd = (n) => Math.round(n * 1e6) / 1e6;
const A = "https://v3.fal.media/files/a.png";
const unitsHeld = [
  ["alibaba/qwen-image-3/text-to-image", { prompt: "a fox" }, 0.075],
  ["alibaba/qwen-image-3/edit", { prompt: "a fox", image_urls: [A], num_images: 3 }, 0.225],
  ["bytedance/seedream/v5.5/edit", { prompt: "a fox", image_urls: [A, A], num_images: 2 }, 2 * (0.1185 + 2 * 0.012)],
  ["bytedance/seedream/v5/pro/us/edit", { prompt: "a fox", image_urls: [A, A, A] }, 0.135 + 2 * 0.0045],
  ["bytedance/seedream/v5.5/layerize", { image_url: A }, 30 * 0.0405 + 0.012],
  ["kling/v4/image-to-image", { prompt: "a fox", image_urls: [A, A], elements: [{ frontal_image_url: A }], result_type: "series" }, 4 * 0.157 + 3 * 0.003],
  ["kling/v4/text-to-image", { prompt: "a fox", result_type: "series", series_amount: "auto" }, 10 * 0.157],
  ["kling/v4/long-image", { prompt: "a fox", subject_image_url: A }, 0.865],
  ["alibaba/happy-horse/image-to-video", { prompt: "a fox", image_url: A }, 1.4],
  ["fal-ai/vidu/q4/reference-to-video", { prompt: "a fox", duration: 16 }, 6.24],
  ["lightricks/ltx-2.5/text-to-video/fast", { prompt: "a fox" }, 6],
  ["lightricks/ltx-2.5/image-to-video/pro", { prompt: "a fox", image_url: A, duration: 8 }, 1.36],
  ["xai/grok-imagine-video/v1.5/lite/image-to-video", { prompt: "a fox", image_url: A, keyframes: [{}, {}], duration: 10 }, 1.4 + 3 * 0.01],
  ["fal-ai/motion-to-code/glsl", { prompt: "a fox", duration: 2 }, 1.5],
  ["fal-ai/motion-to-code/gsap", { prompt: "a fox", duration: 6.5 }, 2.1],
  ["fal-ai/minimax/hailuo-2.3/standard/text-to-video", { prompt: "a fox" }, 0.28],
  ["fal-ai/minimax/hailuo-2.3/standard/image-to-video", { prompt: "a fox", image_url: A, duration: "10" }, 0.56],
  ["fal-ai/pixverse/v5.5/image-to-video", { prompt: "a fox", image_url: A, duration: "8" }, 1.067 + 0.178],
  ["fal-ai/pixverse/v5.6/transition", { prompt: "a fox" }, 0.333 + 0.2],
  ["mureka/v9.5/generate/song", { prompt: "a song" }, 0.5],
  ["fal-ai/sam-3/image", { image_url: A }, 0.005],
];
for (const [endpoint, input, expected] of unitsHeld) {
  test(`${endpoint} ${JSON.stringify(input)} is held at $${usd(expected)} and booked at it`, async () => {
    const { falQuote, falMeter } = await load();
    const quote = await falQuote(endpoint, input, UNITS);
    assert.ok("usd" in quote, JSON.stringify(quote));
    assert.equal(quote.usd, usd(expected), quote.words);
    const metered = await falMeter().quote("run_model", { endpoint_id: endpoint, input }, pricing(1, "units"), signal);
    assert.equal(metered.chargeOf(text({ request_id: "00000000-0000-4000-8000-0000000000b3", status: "completed", result: { video: { url: A } } })), usd(expected), "booked at its hold");
  });
}

const unitsRefused = [
  ["alibaba/qwen-image-3/text-to-image", { prompt: "a fox", num_images: 7 }, /num_images 7/],
  ["fal-ai/motion-to-code/glsl", { video_url: "https://v3.fal.media/files/v.mp4" }, /video_url/],
  ["fal-ai/minimax/hailuo-2.3/standard/text-to-video", { prompt: "a fox", duration: "8" }, /duration "8"/],
  ["fal-ai/vidu/q4/image-to-video", { prompt: "a fox", duration: 17 }, /duration 17/],
  ["kling/v4/image-to-image", { prompt: "a fox", elements: "x" }, /elements is not a list/],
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

test("a Nano Banana 3 job whose output reports no cost, or a cost over its hold, is booked at its hold", async () => {
  const { falMeter } = await load();
  const quote = await falMeter().quote("run_model", nb3, pricing(1, "units"), signal);
  assert.equal(quote.chargeOf(nb3Done()), quote.holdUsd, "no usage: the hold");
  assert.equal(quote.chargeOf(nb3Done({ cost: "0.01" })), quote.holdUsd, "a cost that is not a number: the hold");
  assert.equal(quote.chargeOf(nb3Done({ cost: quote.holdUsd + 1 })), quote.holdUsd, "over the hold: the hold, never more");
});

test("a bounded video model is offered in the catalog, priced by the most its input lets it cost", async () => {
  const { offerOf } = await import("../dist/fal-catalog.js");
  const { falPricedBy, BOUNDED_BY } = await load();
  assert.deepEqual(falPricedBy(`${S20}/fast/text-to-video`), { length: BOUNDED_BY });
  assert.deepEqual(offerOf({ id: `${S20}/fast/text-to-video`, name: "Seedance 2.0 Fast", category: "text-to-video" })?.priced_by, "length");
  assert.deepEqual(offerOf({ id: "fal-ai/vidu/q4/image-to-video", name: "Vidu Q4", category: "image-to-video" })?.priced_by, "length");
  assert.equal(offerOf({ id: `${S25}/us/draft/complete`, name: "Seedance 2.5 draft", category: "video-to-video" }), undefined, "no bound: not offered");
});
