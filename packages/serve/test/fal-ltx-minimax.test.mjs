// LTX and MiniMax H3 Max on fal, which fal's pricing API states in bare "units": each job is held at fal's list price for
// it, from its model page and OpenAPI (read 2026-12-10), never under it.
//  - LTX Video 13B distilled image-to-video: exact, $0.04 a second of its num_frames at 24 fps, twice that with the
//    detail pass.
//  - LTX 2.5 audio-to-video (fast, pro): billed per second of its input audio, read before the call where it plays
//    (an MP3 or a PCM WAV), in whole seconds; else held at the most its OpenAPI takes (20 s fast, 10 s pro).
//  - H3 Max relight: billed per second of the input video, whose length serve does not read (a video's only length is
//    its header's), so held at the most its OpenAPI takes at the job's resolution.
//  - LTX 2.5 alpha-gen, hdr and reframe, H3 Max recast, reframe-video and 3d-to-video: no bound from their input and
//    OpenAPI, so refused, never estimated.
//  - LTX 2.5 upscale: bounded by its OpenAPI, but at $180 to $289 a job whatever the video's length, so refused too
//    until a video's length is read.
// get_pricing is faked; no live fal call.
import assert from "node:assert/strict";
import { test } from "node:test";

const load = () => import("../dist/fal-price.js");
const text = (body) => ({ content: [{ type: "text", text: JSON.stringify(body) }] });
const signal = new AbortController().signal;
const units = (unitPrice) => ({ unit: "units", unitPrice });
const pricing = (unitPrice) => async (tool, args) => {
  assert.equal(tool, "get_pricing");
  return { structuredContent: { prices: [{ endpoint_id: args.endpoint_id, unit: "units", unit_price: unitPrice, currency: "USD" }] } };
};
const done = (result) => text({ request_id: "00000000-0000-4000-8000-0000000000c1", status: "completed", result });
const near = (a, b) => typeof a === "number" && Math.abs(a - b) < 1e-9;

/** A PCM WAV of `seconds` of silence, 4 kHz mono 8-bit. */
function silentWav(seconds) {
  const samples = Math.round(seconds * 4000);
  const b = Buffer.alloc(44 + samples, 128);
  b.write("RIFF", 0, "latin1");
  b.writeUInt32LE(36 + samples, 4);
  b.write("WAVEfmt ", 8, "latin1");
  b.writeUInt32LE(16, 16);
  b.writeUInt16LE(1, 20);
  b.writeUInt16LE(1, 22);
  b.writeUInt32LE(4000, 24);
  b.writeUInt32LE(4000, 28);
  b.writeUInt16LE(1, 32);
  b.writeUInt16LE(8, 34);
  b.write("data", 36, "latin1");
  b.writeUInt32LE(samples, 40);
  return new Uint8Array(b);
}
const ON_FAL = "https://v3b.fal.media/files/b/x/voice.wav";
const VIDEO = "https://v3b.fal.media/files/b/x/clip.mp4";
/** A media reader serving `files` by URL, recording each read. */
const reader = (files) => {
  const read = [];
  const media = async (url) => {
    read.push(url);
    if (!(url in files)) throw new Error("no such file");
    return files[url];
  };
  return { read, media };
};

const LTX13 = "fal-ai/ltx-video-13b-distilled/image-to-video";
test("LTX Video 13B distilled image-to-video is held at $0.04 a second of its frames at 24 fps, twice that with the detail pass", async () => {
  const { falQuote, falPricedBy } = await load();
  const at = async (input) => falQuote(LTX13, { prompt: "a fox", image_url: "https://v3b.fal.media/files/b/x/a.png", ...input }, units(0.04));
  const cases = [
    [{}, (121 / 24) * 0.04],
    [{ num_frames: 241 }, (241 / 24) * 0.04],
    [{ num_frames: 1441, frame_rate: 60, resolution: "480p" }, (1441 / 24) * 0.04],
    [{ num_frames: 121, enable_detail_pass: true }, (121 / 24) * 0.08],
  ];
  for (const [input, exact] of cases) {
    const quote = await at(input);
    assert.ok("usd" in quote, JSON.stringify(quote));
    assert.ok(quote.usd >= exact && quote.usd - exact < 2e-6, `${JSON.stringify(input)}: ${quote.usd} against ${exact} (${quote.words})`);
  }
  assert.match((await at({ num_frames: 1442 })).unpriceable ?? "", /num_frames 1442/);
  assert.match((await at({ enable_detail_pass: "yes" })).unpriceable ?? "", /enable_detail_pass "yes"/);
  assert.deepEqual(falPricedBy(LTX13), { length: "the most its input lets it cost" });
});

// Its page prices "per second of generated video (at 24 fps)" and does not say whether a slower frame_rate (its OpenAPI
// takes 1 to 60) is billed by its frames or by the seconds they play: a job under 24 fps is held at the seconds they
// play, the longer.
test("LTX Video 13B distilled image-to-video under 24 fps is held at the seconds its frames play, never at 24 fps", async () => {
  const { falQuote, falMeter } = await load();
  const at = async (input) => falQuote(LTX13, { prompt: "a fox", image_url: "https://v3b.fal.media/files/b/x/a.png", ...input }, units(0.04));
  const cases = [
    [{ num_frames: 1441, frame_rate: 1 }, 1441 * 0.04],
    [{ num_frames: 1441, frame_rate: 1, enable_detail_pass: true }, 1441 * 0.08],
    [{ num_frames: 121, frame_rate: 12 }, (121 / 12) * 0.04],
    [{ num_frames: 121, frame_rate: 24 }, (121 / 24) * 0.04],
    [{ num_frames: 121, frame_rate: 60 }, (121 / 24) * 0.04],
  ];
  for (const [input, exact] of cases) {
    const quote = await at(input);
    assert.ok("usd" in quote, JSON.stringify(quote));
    assert.ok(quote.usd >= exact && quote.usd - exact < 1e-4, `${JSON.stringify(input)}: ${quote.usd} against ${exact} (${quote.words})`);
  }
  assert.match((await at({ frame_rate: 0 })).unpriceable ?? "", /frame_rate 0/);
  assert.match((await at({ frame_rate: "slow" })).unpriceable ?? "", /frame_rate "slow"/);
  const metered = await falMeter({ onlyFalMedia: true }).quote("run_model", { endpoint_id: LTX13, input: { prompt: "a fox", image_url: "https://v3b.fal.media/files/b/x/a.png", num_frames: 1441, frame_rate: 1 } }, pricing(0.04), signal);
  assert.ok(metered.holdUsd >= 57.64, `held at ${metered.holdUsd}`);
  assert.equal(metered.chargeOf(done({ video: { url: VIDEO, duration: 1441 } })), metered.holdUsd, "booked at its hold");
});

const A2V_FAST = "lightricks/ltx-2.5/audio-to-video/fast";
const A2V_PRO = "lightricks/ltx-2.5/audio-to-video/pro";
test("LTX 2.5 audio-to-video is held per second of the audio it is given, read before the call, in whole seconds", async () => {
  const { falQuote } = await load();
  const { read, media } = reader({ [ON_FAL]: silentWav(7.5) });
  const fast = await falQuote(A2V_FAST, { audio_url: ON_FAL, prompt: "a singer" }, units(0.01), { media });
  assert.ok(near(fast.usd, 1.04), JSON.stringify(fast));
  assert.ok(near(fast.units, 104));
  assert.match(fast.words, /7\.5 s/);
  const pro = await falQuote(A2V_PRO, { audio_url: ON_FAL, image_url: "https://v3b.fal.media/files/b/x/a.png" }, units(0.01), { media });
  assert.ok(near(pro.usd, 1.36), JSON.stringify(pro));
  assert.deepEqual(read, [ON_FAL, ON_FAL]);
});

test("LTX 2.5 audio-to-video whose audio can't be read is held at the most its OpenAPI takes: 20 s fast, 10 s pro", async () => {
  const { falQuote } = await load();
  // An mp4's length is its header's, which is not trusted; a file off fal's media is not read on this route.
  const { read, media } = reader({ "https://v3b.fal.media/files/b/x/voice.mp4": new Uint8Array([0, 0, 0, 24, 102, 116, 121, 112]) });
  const unreadable = await falQuote(A2V_FAST, { audio_url: "https://v3b.fal.media/files/b/x/voice.mp4", prompt: "x" }, units(0.01), { media });
  assert.ok(near(unreadable.usd, 2.6), JSON.stringify(unreadable));
  const elsewhere = await falQuote(A2V_FAST, { audio_url: "https://media.example/voice.wav", prompt: "x" }, units(0.01), { media });
  assert.ok(near(elsewhere.usd, 2.6), JSON.stringify(elsewhere));
  assert.deepEqual(read, ["https://v3b.fal.media/files/b/x/voice.mp4"], "a file off fal's media is never read on this route");
  assert.ok(near((await falQuote(A2V_PRO, { audio_url: "data:audio/wav;base64,AAAA", prompt: "x" }, units(0.01), { media })).usd, 1.7));
  assert.ok(near((await falQuote(A2V_PRO, { audio_url: ON_FAL, prompt: "x" }, units(0.01))).usd, 1.7), "no reader: the most");
});

test("an LTX 2.5 audio-to-video job on the meter is held at its audio's length, copied to fal's storage from another host, and booked at its hold", async () => {
  const { falMeter } = await load();
  const media = async (url) => {
    assert.equal(url, "https://media.example/voice.wav");
    return silentWav(3.2);
  };
  const ask = async (tool, args) => {
    if (tool === "get_pricing") return pricing(0.01)(tool, args);
    assert.equal(tool, "upload_file");
    return text({ cdn_url: "https://v3b.fal.media/files/b/up/input.wav" });
  };
  const quote = await falMeter({ media }).quote("run_model", { endpoint_id: A2V_FAST, input: { audio_url: "https://media.example/voice.wav", prompt: "x" } }, ask, signal);
  assert.equal(quote.unpriceable, undefined, quote.unpriceable);
  assert.ok(near(quote.holdUsd, 0.52), String(quote.holdUsd));
  assert.equal(quote.args.input.audio_url, "https://v3b.fal.media/files/b/up/input.wav", "fal is sent the bytes measured");
  assert.ok(near(quote.chargeOf(done({ video: { url: VIDEO, duration: 3 } })), 0.52), "booked at its hold");
});

test("a rise in get_pricing's rate raises the hold; a fall never lowers it under the model page", async () => {
  const { falQuote } = await load();
  assert.ok(near((await falQuote(A2V_FAST, { audio_url: ON_FAL, prompt: "x" }, units(0.02))).usd, 5.2));
  assert.ok(near((await falQuote(A2V_FAST, { audio_url: ON_FAL, prompt: "x" }, units(0.005))).usd, 2.6));
});

const UPSCALE = "lightricks/ltx-2.5/upscale";
test("LTX 2.5 upscale is refused at every resolution, never held at its OpenAPI's most nor estimated, and not offered", async () => {
  const { falQuote, falMeter, falPricedBy, falRateDecided } = await load();
  const { offerOf } = await import("../dist/fal-catalog.js");
  for (const resolution of ["1080p", "4k", "8k", undefined]) {
    const input = { video_url: VIDEO, ...(resolution ? { resolution } : {}) };
    for (const estimate of [false, true]) {
      const quote = await falQuote(UPSCALE, input, units(0.08), { estimate });
      assert.match(quote.unpriceable ?? "", /\$180 to \$289 on every job/, `${resolution}: ${JSON.stringify(quote)}`);
    }
    const metered = await falMeter({ onlyFalMedia: true, estimate: true }).quote("run_model", { endpoint_id: UPSCALE, input }, pricing(0.08), signal);
    assert.ok(metered.unpriceable, `${resolution}: held at ${metered.holdUsd}`);
    assert.equal(metered.holdUsd, 0);
  }
  assert.equal(falRateDecided(UPSCALE), false);
  assert.equal(falPricedBy(UPSCALE), undefined);
  assert.equal(offerOf({ id: UPSCALE, name: UPSCALE, category: "video-to-video" }), undefined);
});

const RELIGHT = "minimax/h3-max/relight";
test("H3 Max relight is held per second of its source video at its resolution, at the 15 s its OpenAPI takes at most", async () => {
  const { falQuote } = await load();
  const at = async (input, options) => falQuote(RELIGHT, { video_url: VIDEO, reference_image_url: "https://v3b.fal.media/files/b/x/s.png", ...input }, units(0.05), options);
  assert.ok(near((await at({})).usd, 15 * 0.08), "768P, its default");
  assert.ok(near((await at({ resolution: "480P" })).usd, 15 * 0.05));
  assert.ok(near((await at({ resolution: "1080P" })).usd, 15 * 0.16));
  assert.ok(near((await at({ resolution: "2K" })).usd, 15 * 0.32));
  assert.match((await at({ resolution: "4K" })).unpriceable ?? "", /resolution "4K"/);
  // A video's length is never read, even one that plays as audio would: its only length is its header's.
  const { read, media } = reader({ [VIDEO]: silentWav(4.2) });
  assert.ok(near((await at({}, { media })).usd, 15 * 0.08));
  assert.deepEqual(read, [], "no video is read");
});

test("an endpoint priced from its input is booked at its hold, and one held at a video's longest is never charged it, whatever its output states", async () => {
  const { falMeter } = await load();
  // The frames named: exact, booked at its hold. A video's length is never read: an estimate, its charge unknown with no
  // cost stated.
  for (const [endpoint, input, unitPrice, booked] of [
    [LTX13, { prompt: "a fox", image_url: "https://v3b.fal.media/files/b/x/a.png", num_frames: 121 }, 0.04, "hold"],
    [RELIGHT, { video_url: VIDEO, reference_image_url: "https://v3b.fal.media/files/b/x/s.png" }, 0.05, null],
  ]) {
    const quote = await falMeter({ onlyFalMedia: true }).quote("run_model", { endpoint_id: endpoint, input }, pricing(unitPrice), signal);
    assert.equal(quote.unpriceable, undefined, `${endpoint}: ${quote.unpriceable}`);
    assert.ok(quote.holdUsd > 0, endpoint);
    assert.equal(quote.chargeOf(done({ video: { url: VIDEO, duration: 2 } })), booked === "hold" ? quote.holdUsd : booked, endpoint);
  }
});

const NO_BOUND = [
  ["lightricks/ltx-2.5/alpha-gen", { video_url: VIDEO }, 0.1, /3072 frames/],
  ["lightricks/ltx-2.5/hdr", { video_url: VIDEO }, 0.2, /no longest/],
  ["lightricks/ltx-2.5/reframe", { video_url: VIDEO, resolution: "720p" }, 0.1, /no longest/],
  ["minimax/h3-max/recast", { video_url: VIDEO, reference_image_urls: ["https://v3b.fal.media/files/b/x/a.png"] }, 0.05, /2\.5 s/],
  ["minimax/h3-max/reframe-video", { video_url: VIDEO }, 0.05, /overlap/],
  ["minimax/h3-max/3d-to-video", { video_url: VIDEO, reference_image_urls: ["https://v3b.fal.media/files/b/x/a.png"] }, 0.05, /reference tokens/],
];
for (const [endpoint, input, unitPrice, why] of NO_BOUND) {
  test(`${endpoint} has no bound from its input and OpenAPI: refused, never estimated, and not offered`, async () => {
    const { falQuote, falPricedBy } = await load();
    const { offerOf } = await import("../dist/fal-catalog.js");
    const quote = await falQuote(endpoint, input, units(unitPrice));
    assert.match(quote.unpriceable ?? "", why, JSON.stringify(quote));
    const estimated = await falQuote(endpoint, input, units(unitPrice), { estimate: true });
    assert.match(estimated.unpriceable ?? "", why, `an estimate of one unit would hold it under fal's cost: ${JSON.stringify(estimated)}`);
    assert.equal(falPricedBy(endpoint), undefined);
    assert.equal(offerOf({ id: endpoint, name: endpoint, category: "video-to-video" }), undefined);
  });
}

test("the priced endpoints are offered in the catalog, priced by the most their input lets them cost", async () => {
  const { offerOf } = await import("../dist/fal-catalog.js");
  for (const [id, category] of [[A2V_FAST, "audio-to-video"], [A2V_PRO, "audio-to-video"], [RELIGHT, "video-to-video"], [LTX13, "image-to-video"]]) {
    assert.equal(offerOf({ id, name: id, category })?.priced_by, "length", id);
  }
});
