// Video-to-video fal models billed by a length no input states, held and booked at the most their schema lets a job
// cost (fal's model pages and OpenAPI, read 2026-12-10): Recast Pro (per second of a 5 to 45 s source video, by
// resolution) and Happy Horse video-edit (per input second and per output second, by resolution: an input of 3 to 60 s,
// an output capped at 15 s). SAM 3.1's video endpoints bill per 16 frames of an input video whose length nothing bounds,
// and stay refused. get_pricing is faked; no live fal call.
import assert from "node:assert/strict";
import { test } from "node:test";

const load = () => import("../dist/fal-price.js");
const text = (body) => ({ content: [{ type: "text", text: JSON.stringify(body) }] });
const signal = new AbortController().signal;
const pricing = (unitPrice, unit) => async (tool, args) => {
  assert.equal(tool, "get_pricing");
  return { structuredContent: { prices: [{ endpoint_id: args.endpoint_id, unit, unit_price: unitPrice, currency: "USD" }] } };
};
const VIDEO = "https://v3.fal.media/files/v.mp4";
const PHOTO = "https://v3.fal.media/files/p.png";
const RECAST = "fal-ai/recast-pro";
const EDIT = "alibaba/happy-horse/video-edit";

const held = [
  // Recast Pro: $0.12 a second at 480p, $0.24 at 720p (its default), $0.48 at 1080p, for a source of up to 45 s;
  // get_pricing states it in units of $0.05.
  [RECAST, { video_url: VIDEO, reference_image_urls: [PHOTO] }, 0.05, 10.8],
  [RECAST, { video_url: VIDEO, reference_image_urls: [PHOTO], resolution: "480p" }, 0.05, 5.4],
  [RECAST, { video_url: VIDEO, reference_image_urls: [PHOTO], resolution: "1080p", keep_original_outfit: true }, 0.05, 21.6],
  // Happy Horse video-edit: $0.14 per input second and $0.14 per output second at 720p, twice that at 1080p (its
  // default): up to 60 s in and 15 s out; get_pricing states it in units of $0.14.
  [EDIT, { video_url: VIDEO, prompt: "make it snow" }, 0.14, 21],
  [EDIT, { video_url: VIDEO, prompt: "make it snow", resolution: "720p", reference_image_urls: [PHOTO] }, 0.14, 10.5],
];

for (const [endpoint, input, unitPrice, usd] of held) {
  test(`${endpoint} ${JSON.stringify(input)} is held at the most its schema lets it cost, $${usd}, and booked at it`, async () => {
    const { falQuote, falRateDecided, falPricedBy, BOUNDED_BY, falMeter } = await load();
    assert.equal(falRateDecided(endpoint), true);
    assert.deepEqual(falPricedBy(endpoint), { length: BOUNDED_BY });
    const quote = await falQuote(endpoint, input, { unit: "units", unitPrice });
    assert.ok("usd" in quote, quote.unpriceable);
    assert.equal(quote.usd, usd);
    assert.equal(quote.unit, "units");
    const meter = await falMeter().quote("run_model", { endpoint_id: endpoint, input }, pricing(unitPrice, "units"), signal);
    assert.equal(meter.holdUsd, usd);
    const done = text({ request_id: "00000000-0000-4000-8000-0000000000d1", status: "completed", result: { video: { url: VIDEO, duration: 5 } } });
    assert.equal(meter.chargeOf(done), usd, "booked at its hold, not a length its output states");
  });
}

test("a raised unit price raises the hold, never lowers it", async () => {
  const { falQuote } = await load();
  assert.equal((await falQuote(RECAST, { video_url: VIDEO, reference_image_urls: [PHOTO] }, { unit: "units", unitPrice: 0.1 })).usd, 21.6);
  assert.equal((await falQuote(RECAST, { video_url: VIDEO, reference_image_urls: [PHOTO] }, { unit: "units", unitPrice: 0.01 })).usd, 10.8);
});

test("a resolution its page names no rate for is refused", async () => {
  const { falQuote } = await load();
  for (const [endpoint, input, unitPrice] of [
    [RECAST, { video_url: VIDEO, reference_image_urls: [PHOTO], resolution: "4k" }, 0.05],
    [EDIT, { video_url: VIDEO, prompt: "x", resolution: "480p" }, 0.14],
  ]) {
    const quote = await falQuote(endpoint, input, { unit: "units", unitPrice });
    assert.match(quote.unpriceable ?? "", /resolution/, endpoint);
  }
});

test("SAM 3.1's video endpoints stay refused: nothing bounds the length of the video they are billed by", async () => {
  const { falQuote, falMeter } = await load();
  for (const endpoint of ["fal-ai/sam-3-1/video", "fal-ai/sam-3-1/video-rle"]) {
    const quote = await falQuote(endpoint, { video_url: VIDEO, prompt: "person" }, { unit: "units", unitPrice: 0.01 });
    assert.ok("unpriceable" in quote, endpoint);
    // Not even under an estimate: a unit of $0.01 (16 frames) is no estimate of a video of any length.
    const estimated = await falMeter({ estimate: true }).quote("run_model", { endpoint_id: endpoint, input: { video_url: VIDEO } }, pricing(0.01, "units"), signal);
    assert.match(estimated.unpriceable ?? "", /a unit this server can't count/, `${endpoint}: ${JSON.stringify(estimated)}`);
  }
});
