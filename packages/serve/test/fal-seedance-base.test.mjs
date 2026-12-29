// Only the two base paths use this rate. Resolve prices and rules locally.
import assert from "node:assert/strict";
import { test } from "node:test";
import { falMeter, falQuote } from "../dist/fal-price.js";

const lengths = { ruleFor: async () => ({ why: "offline" }) };
const base = "bytedance/seedance-2.5/";
const quote = (path, input, unitPrice = 0.0214) =>
  falQuote(base + path, input, { unit: "1000 tokens", unitPrice }, { lengths });
const image = "https://v3b.fal.media/files/b/x/a.png";

const metered = (path, input, unit_price = 0.0214) =>
  falMeter({ lengths }).quote("run_model", { endpoint_id: base + path, input }, async (name, args) => {
    assert.equal(name, "get_pricing");
    assert.equal(args.endpoint_id, base + path);
    return { structuredContent: { prices: [{ endpoint_id: args.endpoint_id, unit: "1000 tokens", unit_price, currency: "USD" }] } };
  }, new AbortController().signal);

const reported = (billable_units, result = {}) => ({
  content: [{ type: "text", text: JSON.stringify({
    request_id: "00000000-0000-4000-8000-0000000000d1", status: "completed", billable_units, result,
  }) }],
});

for (const [path, input] of [
  ["image-to-video", { prompt: "a fox", image_url: image }],
  ["reference-to-video", { prompt: "a fox", image_urls: [image] }],
]) {
  test(path + " prices 1000-token units at the base rate", async () => {
    const priced = await quote(path, { ...input, duration: 10 });
    assert.equal(priced.unit, "1000 tokens", JSON.stringify(priced));
    assert.equal(priced.units, 283.5);
    assert.equal(priced.usd, 6.0669);
    assert.match(priced.words, /^estimated:/);
    const wrongUnit = await falQuote(base + path, input, { unit: "tokens", unitPrice: 0.0214 }, { lengths });
    assert.ok("unpriceable" in wrongUnit);
  });

  test(path + " reserves the widest frame and books the reported tokens once for a named duration", async () => {
    for (const aspect_ratio of ["1:1", "9:16", "16:9", "21:9"]) {
      const fixed = { ...input, aspect_ratio, resolution: "720p", duration: 10 };
      assert.match((await quote(path, fixed)).words, /^estimated:/);
      const q = await metered(path, fixed);
      assert.equal(q.holdUsd, 6.0669);
      assert.equal(q.chargeOf(reported(87.086)), 1.86364);
      assert.equal(q.chargeOf(reported(121.5)), 2.6001);
      assert.equal(q.chargeOf(reported(283.5)), q.holdUsd);
      assert.equal(q.chargeOf(reported(283.501)), q.holdUsd);
      assert.equal(q.chargeOf(reported(undefined)), q.holdUsd);
      assert.equal(q.chargeOf(reported(121.5, { usage: { cost: 0 } })), 0);
      assert.equal(q.chargeOf(reported(121.5, { usage: { cost: 1.25 } })), 1.25);
    }
  });

  test(path + " leaves an automatic length estimated at 30 seconds", async () => {
    const named = await quote(path, { ...input, duration: 30 });
    assert.equal(named.usd, 18.2007);
    for (const auto of [input, { ...input, duration: "auto" }]) {
      const held = await quote(path, auto);
      assert.match(held.words, /^estimated:/);
      assert.equal(held.usd, named.usd);
      assert.equal(held.units, 850.5);
    }
  });

  test(path + " books reported units in thousands of tokens, rounded once", async () => {
    const q = await metered(path, input);
    // 87.086 × 0.0214 = 1.8636404 provider dollars, before rounding to micro-dollars.
    assert.equal(q.chargeOf(reported(87.086)), 1.86364);
    assert.equal(q.chargeOf(reported(216.9)), 4.64166);
    assert.equal(q.chargeOf(reported(260.1)), 5.56614);
    assert.equal(q.chargeOf(reported(850.5)), q.holdUsd);
    assert.equal(q.chargeOf(reported(850.501)), q.holdUsd);
    assert.equal(q.chargeOf(reported(undefined, { video: { duration: 5 } })), q.holdUsd);
    assert.equal(q.chargeOf(reported(87.086, { usage: { cost: 0 } })), 0);
    const live = await metered(path, input, 0.03);
    assert.equal(live.chargeOf(reported(87.086)), 2.61258);
  });

  // For each list tier, check a fixed 10 s quote and the price of 87.086 reported units on an automatic job.
  for (const [resolution, heldUsd, reportedUsd] of [
    ["480p", 2.6964, 1.86364],
    ["720p", 6.0669, 1.86364],
    ["1080p", 14.926275, 2.037812],
    ["4k", 23.9841, 0.818608],
  ]) {
    test(path + " uses the " + resolution + " list rate for the quote and reported units", async () => {
      const fixed = await quote(path, { ...input, resolution, duration: 10 });
      assert.equal(fixed.usd, heldUsd);
      const auto = await metered(path, { ...input, resolution, duration: "auto" });
      assert.equal(auto.chargeOf(reported(87.086)), reportedUsd);
    });
  }

  test(path + " keeps the regional and flash rates separate", async () => {
    const us = await quote("us/" + path, { ...input, resolution: "1080p", duration: 10 });
    assert.equal(us.usd, 14.926275);
    const flash = await quote("flash/" + path, { ...input, duration: 10 }, 0.014);
    assert.equal(flash.usd, 3.985548);
  });
}

test("a sibling and a suffix do not inherit the base rate", async () => {
  for (const path of ["text-to-video", "image-to-video/unknown", "reference-to-video/unknown"]) {
    const other = await quote(path, { prompt: "a fox", duration: 10 });
    assert.ok("unpriceable" in other, JSON.stringify(other));
  }
});
