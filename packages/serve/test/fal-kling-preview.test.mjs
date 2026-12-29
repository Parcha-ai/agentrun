// Model pages and OpenAPI for Kling 4.5 Preview. No network reads.
import assert from "node:assert/strict";
import dns from "node:dns";
import { syncBuiltinESMExports } from "node:module";
import net from "node:net";
import { after, test } from "node:test";

import { falMeter, falQuote, FAL_OMITTED_PRICES } from "../dist/fal-price.js";
import { quoteFalJob } from "../dist/fal-quote.js";

// Discovery can convert a failed network read into an unpriceable answer. Count
// every attempt, refused, so an assertion on an unpriceable result cannot hide a
// read: fetch, any DNS query (callback, promise or Resolver), and any socket
// connect, which net, tls, http and https all go through.
const attempts = [];
const offline = (what) => {
  attempts.push(what);
  return Object.assign(new Error(`offline test: ${what}`), { code: "EOFFLINE" });
};
const restores = [];
const replace = (owner, name, by) => {
  const original = owner[name];
  owner[name] = by;
  restores.push(() => { owner[name] = original; });
};
replace(globalThis, "fetch", async () => { throw offline("fetch"); });
replace(net.Socket.prototype, "connect", function () {
  const error = offline("socket connect");
  process.nextTick(() => this.destroy(error));
  return this;
});
for (const owner of [dns, dns.Resolver.prototype]) {
  for (const name of Object.keys(owner).filter((key) => /^(lookup|resolve|reverse)/.test(key) && typeof owner[key] === "function")) {
    replace(owner, name, (...args) => {
      const error = offline(`dns ${name}`);
      const callback = args.findLast((arg) => typeof arg === "function");
      if (!callback) throw error;
      process.nextTick(callback, error);
    });
  }
}
for (const owner of [dns.promises, dns.promises.Resolver.prototype]) {
  for (const name of Object.keys(owner).filter((key) => /^(lookup|resolve|reverse)/.test(key) && typeof owner[key] === "function")) {
    replace(owner, name, async () => { throw offline(`dns.promises ${name}`); });
  }
}
syncBuiltinESMExports();
after(() => {
  for (const restore of restores) restore();
  syncBuiltinESMExports();
});

const endpoint = "kling/v4.5-preview/image-to-video";
const price = { unit: "seconds", unitPrice: 0.246 };
const image = "https://v3.fal.media/files/clouds.jpg";
const input = { prompt: "Clouds moving", start_image_url: image };
const models = [
  ["kling/v4.5-preview/text-to-video", { prompt: "Clouds moving" }],
  [endpoint, input],
  ["kling/v4.5-preview/reference-to-video", { prompt: "Clouds moving over @Image1", image_urls: [image] }],
];
const noSchema = {
  ruleFor: async () => { throw new Error("the model has its own duration rule"); },
};
const missingPrice = async (tool) => {
  assert.equal(tool, "get_pricing");
  return { structuredContent: { prices: [] } };
};

for (const [model, needed] of models) for (const [settings, seconds, resolution, usd] of [
  [{}, 10, "1080p", 2.46],
  [{ resolution: "480p" }, 10, "480p", 0.66],
  [{ duration: 5, resolution: "480p" }, 5, "480p", 0.33],
  [{ duration: 5, resolution: "1080p" }, 5, "1080p", 1.23],
  [{ duration: 3 }, 3, "1080p", 0.738],
  [{ duration: 45, resolution: "480p" }, 45, "480p", 2.97],
  [{ duration: 45 }, 45, "1080p", 11.07],
]) {
  test(`${model} quotes ${JSON.stringify(settings)} in video seconds`, async () => {
    const body = Object.freeze({ ...needed, ...settings });
    const quote = await quoteFalJob({
      endpoint: model, input: body, price: { unit: "seconds", unit_price: price.unitPrice },
    });
    assert.equal(quote.usd, usd, JSON.stringify(quote));
    assert.equal(quote.units, seconds);
    assert.equal(quote.unit, "seconds");
    if (resolution === "480p") assert.match(quote.words, /480p/);
    assert.doesNotMatch(quote.words, /^estimated:/);
  });
}

test("an absent price has a fallback only for the exact text-, image- and reference-to-video models", () => {
  for (const [model] of models) assert.deepEqual(FAL_OMITTED_PRICES.get(model), price);
  for (const other of [
    "fal-ai/kling-video/v4.5-preview/image-to-video",
    "kling/v4.5-preview/draft-to-video",
    endpoint + "/fast",
  ]) assert.equal(FAL_OMITTED_PRICES.has(other), false);
});

test("the quote and the meter agree when the price list omits the model", async () => {
  for (const [model, needed] of models) for (const resolution of ["1080p", "480p"]) {
    const job = { ...needed, duration: 24, resolution };
    const quote = await falQuote(model, job, price, { lengths: noSchema });
    const meter = await falMeter({ lengths: noSchema }).quote("run_model", { endpoint_id: model, input: job }, missingPrice, new AbortController().signal);
    assert.equal(meter.unpriceable, undefined);
    assert.equal(meter.holdUsd, resolution === "480p" ? 1.584 : 5.904);
    assert.equal(meter.holdUsd, quote.usd);
    assert.match(meter.basis, /names no price/);
  }
});

test("each resolution keeps its rate for every supported duration", async () => {
  for (const [resolution, mills] of [["480p", 66], ["1080p", 246]]) {
    for (let duration = 3; duration <= 45; ++duration) {
      const quote = await falQuote(endpoint, { ...input, duration, resolution }, price, { lengths: noSchema });
      assert.equal(quote.usd, duration * mills / 1000);
      assert.equal(quote.units, duration);
    }
  }
});

test("automatic or invalid lengths and unsupported resolutions have no exact quote", async () => {
  for (const [model, needed] of models) for (const settings of [
    ...[null, 0, 2, 46, 4.5, "5", true].map(duration => ({ duration })),
    ...[null, "720p", "4k", 480].map(resolution => ({ resolution, duration: 10 })),
  ]) {
    const answer = await falQuote(model, { ...needed, ...settings }, price, { lengths: noSchema });
    assert.ok(answer.unpriceable, `${model} ${JSON.stringify(settings)}`);
  }
  const other = await falQuote(endpoint, { ...input, duration: 10 }, { ...price, unit: "images" });
  assert.ok(other.unpriceable);
});

test("a prompt-selected duration is never an exact charge with estimation enabled", async () => {
  const quote = await falQuote(endpoint, { ...input, duration: null }, price, {
    estimate: true,
    lengths: { ...noSchema, worstFor: async () => ({
      seconds: { seconds: 45, from: "duration maximum" },
      outputs: { n: 1, from: "one video" },
      megapixels: { why: "billed in seconds" },
    }) },
  });
  assert.match(quote.words, /^estimated:/);
  assert.equal(quote.usd, 11.07);
});

test("a meter keeps no model-page price: once fal states one, the next job is held at it", async () => {
  const meter = falMeter({ lengths: noSchema });
  const job = { endpoint_id: endpoint, input: { ...input, duration: 10, resolution: "1080p" } };
  const signal = new AbortController().signal;
  let stated = [];
  let asked = 0;
  const pricing = async (tool, args) => {
    assert.equal(tool, "get_pricing");
    asked++;
    return { structuredContent: { prices: stated.map((one) => ({ endpoint_id: args.endpoint_id, currency: "USD", ...one })) } };
  };

  const first = await meter.quote("run_model", job, pricing, signal);
  assert.equal(first.holdUsd, 2.46);
  assert.match(first.basis, /names no price/);

  stated = [{ unit: "seconds", unit_price: 0.26 }];
  const second = await meter.quote("run_model", job, pricing, signal);
  assert.equal(second.holdUsd, 2.6);
  assert.equal(asked, 2);

  const third = await meter.quote("run_model", job, pricing, signal);
  assert.equal(third.holdUsd, 2.6);
  assert.equal(asked, 2, "a price fal states is kept");
});

test("no Kling quote or meter attempted network discovery", () => {
  assert.deepEqual(attempts, []);
});
