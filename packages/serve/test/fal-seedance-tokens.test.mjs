// Seedance 2.6 and 2.5 flash: held at the most tokens a job can make, quoted in the units fal bills (at the 720p rate),
// and lowered to the units it states. get_pricing is a fake; no live fal call.
import assert from "node:assert/strict";
import { test } from "node:test";
import { memorySessionStore } from "@parcha/agentrun-kernel/testing";
import { falMeter, falQuote } from "../dist/fal-price.js";
import { cap } from "./adapter-pi-cap-support.mjs";

const lengths = { ruleFor: async () => ({ why: "offline" }) };
const VIDEO = "https://v3b.fal.media/files/b/x/clip.mp4";
const IMAGE = "https://v3b.fal.media/files/b/x/a.png";
const PATHS = ["text-to-video", "image-to-video", "reference-to-video"];
const MODELS = { "2.6": 0.0234, "2.5/flash": 0.014 };
const quote = (model, path, input, unitPrice = MODELS[model]) =>
  falQuote(`bytedance/seedance-${model}/${path}`, input, { unit: "1000 tokens", unitPrice }, { lengths });
const metered = (model, path, input, unit_price = MODELS[model]) =>
  falMeter({ lengths }).quote("run_model", { endpoint_id: `bytedance/seedance-${model}/${path}`, input }, async (_name, args) => ({
    structuredContent: { prices: [{ endpoint_id: args.endpoint_id, unit: "1000 tokens", unit_price, currency: "USD" }] },
  }), new AbortController().signal);
const reported = (billable_units, result = {}) => ({
  content: [{ type: "text", text: JSON.stringify({ request_id: "00000000-0000-4000-8000-0000000000d2", status: "completed", billable_units, result }) }],
});
const inputOf = (path) => ({ prompt: "a fox", ...(path === "image-to-video" ? { image_url: IMAGE } : {}) });

// [model, resolution, 30 s of output, with several input videos, with a single one], worked out apart from the code.
const HOLDS = [
  ["2.6", "720p", 19.929359, 23.913233, 59.551549],
  ["2.6", "1080p", 49.056845, 59.185234, 147.390059],
  ["2.6", "4k", 79.717373, 98.385844, 245.012045],
  ["2.5/flash", "480p", 5.29935, 6.525654, 16.250953],
  ["2.5/flash", "720p", 11.923548, 14.682725, 36.564651],
];
for (const [model, resolution, plain, several, single] of HOLDS) {
  test(`${model} at ${resolution}: 30 s held at $${plain}, $${several} with input videos, $${single} with one`, async () => {
    for (const path of PATHS) {
      const held = await quote(model, path, { ...inputOf(path), resolution, duration: 30 });
      assert.equal(held.usd, plain, held.words);
      assert.match(held.words, /^estimated: /);
      assert.equal(held.unit, "1000 tokens");
      assert.equal(Math.ceil(Math.round(held.units * MODELS[model] * 1e9) / 1e3) / 1e6, held.usd, "its units at the 720p rate make its hold");
    }
    const refs = (video_urls) => quote(model, "reference-to-video", { prompt: "a fox", resolution, duration: "30", video_urls });
    assert.equal((await refs([VIDEO, VIDEO])).usd, several);
    assert.equal((await refs([VIDEO])).usd, single);
    assert.equal((await refs([])).usd, plain, "an empty list names no video");
  });
}

test("a named length holds that length, and one frame", async () => {
  for (const [model, usd] of [["2.6", 6.661559], ["2.5/flash", 3.985548]]) {
    for (const duration of [10, "10"]) assert.equal((await quote(model, "text-to-video", { prompt: "a fox", duration })).usd, usd);
    const least = await quote(model, "text-to-video", { prompt: "a fox", duration: 4 });
    assert.ok(least.usd > 0 && least.usd < usd);
  }
});

const DEAREST = { "2.6": { default: 19.929359, size: 79.717373 }, "2.5/flash": { default: 11.923548, size: 11.923548 } };
for (const model of Object.keys(MODELS)) {
  test(`${model}: a size or length fal does not name is held at the dearest, never $0 or unpriced`, async () => {
    for (const duration of [undefined, null, "auto", "soon", 3, 31, 7.5, -1, 0, "", {}]) {
      assert.equal((await quote(model, "text-to-video", { prompt: "a fox", duration })).usd, DEAREST[model].default, `duration ${JSON.stringify(duration)}`);
    }
    for (const resolution of ["8k", "", 720, {}, "toString", "__proto__"]) {
      assert.equal((await quote(model, "text-to-video", { prompt: "a fox", resolution })).usd, DEAREST[model].size, `resolution ${JSON.stringify(resolution)}`);
    }
    assert.equal((await quote(model, "text-to-video", { prompt: "a fox", draft: true })).usd, DEAREST[model].default, "a setting it does not have");
    for (const task of ["auto", "editing", "extension", "other"]) {
      const held = await quote(model, "reference-to-video", { prompt: "a fox", duration: 4, task });
      assert.ok(held.usd > DEAREST[model].default, `task ${task} may follow its input video's length: ${held.usd}`);
    }
    const plain = await quote(model, "reference-to-video", { prompt: "a fox", duration: 4 });
    assert.equal((await quote(model, "reference-to-video", { prompt: "a fox", duration: 4, task: "reference" })).usd, plain.usd);
  });

  test(`${model}: billed units lower the hold at the 720p rate, up to its units`, async () => {
    const q = await metered(model, "text-to-video", { prompt: "a fox", duration: 10 });
    assert.equal(q.chargeOf(reported(200)), Math.round(200 * MODELS[model] * 1e6) / 1e6);
    assert.equal(q.chargeOf(reported(q.limits.unitLimit)), q.holdUsd);
    assert.equal(q.chargeOf(reported(q.limits.unitLimit + 0.001)), q.holdUsd, "past its bound");
    assert.equal(q.chargeOf(reported(undefined)), q.holdUsd, "no units: its estimate");
    assert.equal(q.chargeOf(reported(200, { usage: { cost: 1.25 } })), 1.25, "a stated cost wins");
  });

  test(`${model}: units of a job that names an input video price nothing`, async () => {
    const q = await metered(model, "reference-to-video", { prompt: "a fox", duration: 10, video_urls: [VIDEO] });
    assert.equal(q.limits.unitUsd, undefined);
    assert.equal(q.chargeOf(reported(200)), q.holdUsd);
    assert.equal(q.chargeOf(reported(200, { usage: { cost: 1.25 } })), 1.25);
  });

  test(`${model}: a price fal raises raises the hold and the rate, a lower one does not lower them`, async () => {
    const input = { prompt: "a fox", duration: 10 };
    const at = await metered(model, "text-to-video", input);
    const up = await metered(model, "text-to-video", input, MODELS[model] * 2);
    assert.ok(Math.abs(up.holdUsd - at.holdUsd * 2) < 2e-6);
    assert.ok(Math.abs(up.chargeOf(reported(100)) - at.chargeOf(reported(100)) * 2) < 2e-6);
    assert.equal((await metered(model, "text-to-video", input, MODELS[model] / 2)).holdUsd, at.holdUsd);
  });
}

// Units a result states, worked out at the model's 720p rate whatever the resolution.
for (const [model, input, units, usd] of [
  ["2.5/flash", { duration: 10, resolution: "720p" }, 200, 2.8],
  ["2.6", { duration: 30, resolution: "720p" }, 650, 15.21],
  ["2.6", { duration: 30, resolution: "1080p" }, 1600, 37.44],
]) {
  test(`${model} at ${input.resolution}: ${units} stated units settle at $${usd}`, async () => {
    const q = await metered(model, "text-to-video", { prompt: "a fox", ...input });
    assert.ok(q.holdUsd > usd);
    assert.equal(q.chargeOf(reported(units)), usd);
  });
}

test("the units fal can bill for each frame it makes are below the units held", async () => {
  const FRAMES = {
    "480p": [[854, 480], [752, 560], [640, 640], [992, 432]],
    "720p": [[1280, 720], [1112, 834], [960, 960], [1470, 630]],
    "1080p": [[1920, 1080], [1664, 1248], [1440, 1440], [2206, 946]],
    "4k": [[3840, 2160], [3326, 2494], [2880, 2880], [4398, 1886]],
  };
  const RATES = { "2.6": { "720p": 0.0234, "1080p": 0.0256, "4k": 0.0104 }, "2.5/flash": { "480p": 0.014, "720p": 0.014 } };
  for (const [model, sizes] of Object.entries(RATES)) {
    for (const [resolution, rate] of Object.entries(sizes)) {
      const held = await quote(model, "text-to-video", { prompt: "a fox", resolution, duration: 30 });
      for (const [width, height] of FRAMES[resolution]) {
        const billed = (width * height * 721) / 1024 / 1000 * (rate / MODELS[model]);
        assert.ok(billed < held.units, `${model} ${resolution} ${width}x${height}: ${billed} of ${held.units}`);
      }
    }
  }
});

test("2.5's base and /us/ endpoints keep their own rule", async () => {
  for (const path of ["us/text-to-video", "us/image-to-video", "image-to-video", "reference-to-video"]) {
    const held = await falQuote(`bytedance/seedance-2.5/${path}`, { prompt: "a fox", image_url: IMAGE, duration: 10 }, { unit: "1000 tokens", unitPrice: 0.0214 }, { lengths });
    assert.equal(held.usd, 6.0669);
    assert.equal(held.units, 283.5);
  }
  const video = await falQuote("bytedance/seedance-2.5/reference-to-video", { prompt: "a fox", video_urls: [VIDEO] }, { unit: "1000 tokens", unitPrice: 0.0214 }, { lengths });
  assert.ok("unpriceable" in video);
});

test("under two providers' allowances, a job draws fal's and the pool, never the other's", async () => {
  const q = await metered("2.6", "text-to-video", { prompt: "a fox" });
  const other = 20;
  const paidWith = async (pool) => {
    const allowances = [{ provider: "fal", usd: 12.5 }, { provider: "another", usd: other }];
    const store = memorySessionStore();
    return cap.runCap({ sessions: store, capUsd: () => 12.5 + other + pool, modelOf: () => undefined, allowances: () => allowances }).tools(await store.open(cap.TOOL_SESSION));
  };
  const job = { id: "j1", name: "fal", holdUsd: q.holdUsd, basis: "its price", chargedBy: "fal", tool: "fal", onModelKey: true };
  const short = await paidWith(q.holdUsd - 12.5 - 0.01);
  await assert.rejects(short.admit(job), (error) => {
    assert.equal(error.code, "spend_cap_reached");
    assert.match(error.message, /fal's allowance and the run's remaining budget can't cover this request/);
    return true;
  });
  const enough = await paidWith(q.holdUsd - 12.5 + 0.01);
  assert.equal((await enough.admit(job)).heldUsd, q.holdUsd);
});
