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
  assert.equal(bounded.length, 15);
  assert.deepEqual(new Set(bounded.map((entry) => entry.units.join())), new Set(["1000 tokens"]));
  assert.equal(bounded.find((entry) => entry.endpoint === `${S25}/us/text-to-video`).base, 0.0214);
  assert.equal(decidedRates().bounded.length, 15);
});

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
