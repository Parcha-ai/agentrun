// The fal models that enhance a video they are given (Topaz's video endpoints, Clarity's crystal video upscaler,
// Kandinsky's video SR v2) are billed by that video's length, frame rate and resolution, which no input names and
// their schemas do not bound (fal-price.ts UNBOUNDED_VIDEO). Each job of one is refused, never held at a count, a
// length rule or an estimate: none of those is a bound, and a hold under fal's cost could miss by a whole job.
// get_pricing is faked; no live fal call.
import assert from "node:assert/strict";
import { test } from "node:test";

const load = () => import("../dist/fal-price.js");
const signal = new AbortController().signal;
const pricing = (unitPrice, unit) => async (tool, args) => {
  assert.equal(tool, "get_pricing");
  return { structuredContent: { prices: [{ endpoint_id: args.endpoint_id, unit, unit_price: unitPrice, currency: "USD" }] } };
};
// A length rule read from fal's OpenAPI, faked so no test reads fal: one that reads a job's `duration`, which these
// models do not take (a job may still name it, and fal ignores it).
// Its worst case, as a schema that bounds every unit would give one (fal's OpenAPI for these bounds none): faked so a
// refusal here is these endpoints' own, by name, not a worst case read as unbounded.
const lengths = {
  ruleFor: async () => ({ rule: { field: "duration", type: "number", minimum: 1, maximum: 300 } }),
  worstFor: async () => ({ seconds: { seconds: 300, from: "duration up to 300 s" }, outputs: { n: 1, from: "one output" }, megapixels: { megapixels: 1, from: "1 megapixel" } }),
};
const VIDEO = "https://v3.fal.media/files/in.mp4";

// Each endpoint, the price fal's pricing API states for it (its model page's endpointBilling, read 2026-12-10), an
// input, and what its refusal names as unbounded.
const models = [
  ["topaz/deblur/video", 0.01, { video_url: VIDEO }, /frame rate/],
  ["topaz/denoise/video", 0.01, { video_url: VIDEO, model: "Nyx Fast", upscale_factor: 1 }, /frame rate/],
  ["topaz/interpolate/video", 0.01, { video_url: VIDEO, target_fps: 60, slowdown_factor: 1 }, /frame rate/],
  ["topaz/sdr-to-hdr/video", 0.01, { video_url: VIDEO, output_format: "mp4" }, /frame rate/],
  ["topaz/upscale/video/creative", 0.01, { video_url: VIDEO, upscale_factor: 2, target_fps: 30 }, /frame rate/],
  ["topaz/upscale/video/generative", 0.01, { video_url: VIDEO, model: "Starlight Fast 2", target_fps: 30 }, /frame rate/],
  ["topaz/upscale/video/precision", 0.01, { video_url: VIDEO, model: "Proteus", upscale_factor: 2, target_fps: 30, H264_output: true }, /frame rate/],
  ["clarityai/crystal-video-upscaler", 1, { video_url: VIDEO, scale_factor: 2 }, /length/],
  ["kandinsky/video-sr/v2", 0.0003, { video_url: VIDEO, upscale_factor: 2 }, /resolution/],
];

for (const [endpoint, unitPrice, input, names] of models) {
  test(`${endpoint} is refused, in words that say what fal bills it by is unbounded`, async () => {
    const { falQuote } = await load();
    const quote = await falQuote(endpoint, input, { unit: "units", unitPrice }, { lengths });
    assert.ok("unpriceable" in quote, JSON.stringify(quote));
    assert.match(quote.unpriceable, names);
    assert.match(quote.unpriceable, /video it is given/);
  });

  test(`${endpoint} is never estimated, nor held at a length or a count, whatever unit get_pricing states`, async () => {
    const { falQuote, falMeter } = await load();
    for (const unit of ["units", "seconds", "minutes", "frames", "megapixels", "videos"]) {
      const named = { ...input, duration: 1, num_images: 1 };
      const quote = await falQuote(endpoint, named, { unit, unitPrice }, { lengths, estimate: true });
      assert.ok("unpriceable" in quote, `${unit}: ${JSON.stringify(quote)}`);
      const metered = await falMeter({ lengths, estimate: true }).quote("run_model", { endpoint_id: endpoint, input: named }, pricing(unitPrice, unit), signal);
      assert.ok(metered.unpriceable, `${unit}: held at ${metered.holdUsd}`);
      assert.equal(metered.holdUsd, 0);
    }
  });

  test(`${endpoint} has no rate decided, so it is not listed`, async () => {
    const { falRateDecided, falPricedBy } = await load();
    const { offerOf } = await import("../dist/fal-catalog.js");
    assert.equal(falRateDecided(endpoint), false);
    assert.equal(falPricedBy(endpoint), undefined);
    assert.equal(offerOf({ id: endpoint, name: endpoint, category: "video-to-video" }), undefined);
  });
}

test("the refused endpoints are named in falTable, for the weekly check against fal's catalog", async () => {
  const { falTable } = await load();
  const table = new Map(falTable().endpoints.map((entry) => [entry.endpoint, entry]));
  for (const [endpoint] of models) assert.deepEqual(table.get(endpoint)?.named, ["UNBOUNDED_VIDEO"], endpoint);
});
