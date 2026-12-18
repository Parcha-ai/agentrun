// The fal endpoints billed per second, minute or hour of an audio they are given, or of an output that runs as long as
// it: each job is held at that audio's length as it plays (an MP3's frames, a PCM WAV's samples, read before the call),
// times the rate its model page states for its settings, in the steps the page rounds to (or rounded up to a whole unit
// of its rate where the page states none), and booked at that hold. An audio whose length can't be read is held at the
// longest its OpenAPI takes, or refused where it states none. Only endpoints whose model page or OpenAPI says the billed
// length is the audio's are priced so; the rest stay refused (fal-price.ts byMediaLength). get_pricing is faked; no live
// fal call.
import assert from "node:assert/strict";
import { test } from "node:test";
import { SAMPLES } from "./fixtures/media-samples.mjs";

const load = () => import("../dist/fal-price.js");
const text = (body) => ({ content: [{ type: "text", text: JSON.stringify(body) }] });
const signal = new AbortController().signal;
const pricing = (unitPrice, unit) => async (tool, args) => {
  assert.equal(tool, "get_pricing");
  return { structuredContent: { prices: [{ endpoint_id: args.endpoint_id, unit, unit_price: unitPrice, currency: "USD" }] } };
};
const done = (result) => text({ request_id: "00000000-0000-4000-8000-0000000000d1", status: "completed", result });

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
const VOICE = "https://v3b.fal.media/files/b/x/voice.wav";
const IMAGE = "https://v3b.fal.media/files/b/x/face.png";
/** An mp4 on fal's media: its only length is its header's, which is never trusted. */
const MP4 = "https://v3b.fal.media/files/b/x/voice.mp4";
const readers = (seconds) => async (url) => {
  if (url === VOICE) return silentWav(seconds);
  if (url === MP4) return new Uint8Array([0, 0, 0, 24, 102, 116, 121, 112]);
  throw new Error("no such file");
};
/** Length rules that read no OpenAPI: none is derived, and no test reaches fal. */
const NO_RULES = { ruleFor: async () => ({ why: "is not read in this test" }) };
/** The hold is never under `exact` and over it by at most a rounding hair. */
const atLeast = (quote, exact, what) => {
  assert.ok("usd" in quote, `${what}: ${JSON.stringify(quote)}`);
  assert.ok(quote.usd >= exact - 1e-12 && quote.usd - exact < 1e-5, `${what}: held at ${quote.usd}, fal's list price is ${exact} (${quote.words})`);
};

// Each endpoint: its id, get_pricing's unit and the rate it states (each model page's endpointBilling, read
// 2026-12-10), a job, and the cases: [seconds the audio plays (or "mp4": unreadable), settings, fal's list price in USD
// (null: refused)].
const OMNIHUMAN = "fal-ai/bytedance/omnihuman";
const OMNIHUMAN_2 = "bytedance/omnihuman/v2";
const KLING_PRO = "fal-ai/kling-video/ai-avatar/v2/pro";
const KLING_STANDARD = "fal-ai/kling-video/ai-avatar/v2/standard";
const SYNC_3 = "fal-ai/sync-lipsync/v3/image-to-video";
const H3_LIPSYNC = "minimax/h3-max/lip-sync/image-to-video";
const VIBEMV = "pixverse/music-video/vibemv";
const CLEAN = "veed/clean-audio";
const KOTOBA = "kotoba-technologies/kotoba-stt/v1/speech-to-text";
const SCRIBE_2 = "fal-ai/elevenlabs/speech-to-text/scribe-v2";
const ALIGN = "fal-ai/elevenlabs/forced-alignment";
const SPAN = "fal-ai/sam-audio/span-separate";

const priced = [
  // A video whose length follows its audio is held at the next whole second past the audio's length, floor + 1: its
  // last frame can run past the audio, so an audio of exactly 10 s holds 11 s.
  // OmniHuman: "Duration of audio input/video output as used for billing" (OpenAPI), $0.14 a second, audio under 30 s.
  [OMNIHUMAN, "seconds", 0.14, { image_url: IMAGE }, [[9.4, {}, 10 * 0.14], [10, {}, 11 * 0.14], ["mp4", {}, 31 * 0.14]]],
  // OmniHuman v2: the same billing duration, $0.105 a second, audio 4 to 300 s.
  [OMNIHUMAN_2, "seconds", 0.105, { image_url: IMAGE }, [[9.4, {}, 10 * 0.105], [10, {}, 11 * 0.105], ["mp4", {}, 301 * 0.105]]],
  // Kling AI Avatar v2: per second, its video "Matches audio length"; no longest audio stated.
  [KLING_PRO, "seconds", 0.115, { image_url: IMAGE }, [[9.4, {}, 10 * 0.115], [10, {}, 11 * 0.115], ["mp4", {}, null]]],
  [KLING_STANDARD, "seconds", 0.0562, { image_url: IMAGE }, [[9.4, {}, 10 * 0.0562], [10, {}, 11 * 0.0562], ["mp4", {}, null]]],
  // sync-3 image-to-video: "The output video matches its duration" (its audio_url), $8 a minute, billed per output second.
  [SYNC_3, "minutes", 8, { image_url: IMAGE }, [[9.4, {}, (10 / 60) * 8], [10, {}, (11 / 60) * 8], ["mp4", {}, null]]],
  // H3 Max lip-sync: the video "matches the supplied audio duration" (up to 15 minutes), per second by resolution
  // (768P its default), 1.2x for a video over 15 s.
  [H3_LIPSYNC, "seconds", 0.05, { image_url: IMAGE }, [
    [9.4, {}, 10 * 0.08],
    [14.5, {}, 15 * 0.08],
    [15, {}, 16 * 0.08 * 1.2],
    [15.2, {}, 16 * 0.08 * 1.2],
    [9.4, { resolution: "480P" }, 10 * 0.05],
    [9.4, { resolution: "1080P" }, 10 * 0.16],
    [9.4, { resolution: "2K" }, 10 * 0.32],
    [9.4, { resolution: "4K" }, null],
    ["mp4", {}, 901 * 0.08 * 1.2],
  ]],
  // VibeMV: "Audio is billed in whole seconds, rounded up, with a 10-second minimum and a 6-minute maximum", $0.06 a
  // second at 720p (its default), $0.09 at 1080p.
  // Audio-only outputs and inputs (VibeMV bills its audio) keep whole units rounded up: 12 s of audio is 12 s.
  [VIBEMV, "seconds", 0.06, {}, [[9.4, {}, 10 * 0.06], [12, {}, 12 * 0.06], [12.3, {}, 13 * 0.06], [12.3, { resolution: "1080p" }, 13 * 0.09], [12.3, { resolution: "4k" }, null], ["mp4", {}, 360 * 0.06]]],
  // VEED Clean Audio: $0.0125 a minute of input audio, "rounded to whole seconds, then up to full minutes, with a
  // 1-minute minimum"; up to 30 minutes.
  [CLEAN, "minutes", 0.0125, {}, [[9.4, {}, 0.0125], [61, {}, 2 * 0.0125], ["mp4", {}, 30 * 0.0125]]],
  // Kotoba STT: "$0.25 per hour of input audio; billed per input audio second"; up to 2 minutes.
  [KOTOBA, "seconds", 0.0000694444, { language: "ja" }, [[9.4, {}, (10 * 0.25) / 3600], [10, {}, (10 * 0.25) / 3600], ["mp4", {}, (120 * 0.25) / 3600]]],
  // Scribe v2: $0.008 a minute of input audio, 30% more with keyterms; no rounding stated, so in whole minutes.
  [SCRIBE_2, "minutes", 0.008, {}, [[9.4, {}, 0.008], [61, {}, 2 * 0.008], [9.4, { keyterms: ["fal"] }, 0.008 * 1.3], [9.4, { keyterms: [] }, 0.008], ["mp4", {}, null]]],
  // Forced alignment: "$0.22 per hour of audio input. It will be rounded upwards to the nearest hour"; up to 10 hours.
  [ALIGN, "units", 0.22, { text: "hello" }, [[9.4, {}, 0.22], ["mp4", {}, 10 * 0.22]]],
  // SAM Audio span-separate: "$0.05 per 30s of output audio", "$0.025 per 30s per additional reranking candidate"
  // (1 to 7); its output is "the full audio length" (or less, trimmed to its spans).
  [SPAN, "units", 0.05, { spans: [{ start: 0, end: 1 }] }, [[9.4, {}, 0.05], [31, {}, 2 * 0.05], [9.4, { reranking_candidates: 3 }, 0.05 + 2 * 0.025], [9.4, { reranking_candidates: 8 }, null], ["mp4", {}, null]]],
];

for (const [endpoint, unit, unitPrice, job, cases] of priced) {
  test(`${endpoint} is held at its audio's played length at its model page's rate, or at its OpenAPI's longest`, async () => {
    const { falQuote } = await load();
    for (const [seconds, settings, want] of cases) {
      const audio = seconds === "mp4" ? MP4 : VOICE;
      const input = { ...job, audio_url: audio, ...settings };
      const quote = await falQuote(endpoint, input, { unit, unitPrice }, { media: readers(seconds === "mp4" ? 1 : seconds), lengths: NO_RULES });
      const what = `${endpoint} ${seconds} s ${JSON.stringify(settings)}`;
      if (want === null) assert.ok("unpriceable" in quote, `${what}: ${JSON.stringify(quote)}`);
      else atLeast(quote, want, what);
    }
  });
}

test("each is listed as priced by the most its input lets it cost, and named in the table in get_pricing's unit and rate", async () => {
  const { falPricedBy, falTable, BOUNDED_BY } = await load();
  const table = new Map(falTable().endpoints.map((entry) => [entry.endpoint, entry]));
  for (const [endpoint, unit, unitPrice] of priced) {
    assert.deepEqual(falPricedBy(endpoint), { length: BOUNDED_BY }, endpoint);
    assert.deepEqual(table.get(endpoint), { endpoint, units: [unit], base: unitPrice, named: ["BOUNDED"] }, endpoint);
  }
});

test("a rise in get_pricing's rate raises the hold; a fall never lowers it under the model page's", async () => {
  const { falQuote } = await load();
  const input = { image_url: IMAGE, audio_url: VOICE };
  const media = readers(9.4);
  const doubled = await falQuote(OMNIHUMAN, input, { unit: "seconds", unitPrice: 0.28 }, { media });
  const halved = await falQuote(OMNIHUMAN, input, { unit: "seconds", unitPrice: 0.07 }, { media });
  atLeast(doubled, 10 * 0.28, "doubled");
  atLeast(halved, 10 * 0.14, "halved");
  // The units' rate is the bound's base either way, never get_pricing's: a fall leaves it at $0.14, a rise scales it.
  assert.match(halved.words, /: 10 units at \$0\.14 \(its bound's base rate per second\) at most /, halved.words);
  assert.match(doubled.words, /: 10 units at \$0\.14 \(its bound's base rate per second\) × 2 \(get_pricing states \$0\.28, over the \$0\.14 /, doubled.words);
  for (const quote of [halved, doubled]) assert.doesNotMatch(quote.words, /get_pricing's rate/, quote.words);
  assert.match((await falQuote(OMNIHUMAN, input, { unit: "minutes", unitPrice: 8.4 }, { media })).unpriceable ?? "", /decided per second/);
});

test("a job held at the longest its OpenAPI takes, as no length was read for it, is quoted as estimated; one held at its audio's own length is not", async () => {
  const { falQuote } = await load();
  const media = readers(9.4);
  const price = { unit: "seconds", unitPrice: 0.05 };
  // An mp4 is never timed: the job is held at 900 s, to the next whole second past it, × 1.2 past 15 s, at 1080P's $0.16.
  const unread = await falQuote(H3_LIPSYNC, { image_url: IMAGE, audio_url: MP4, resolution: "1080P" }, price, { media, lengths: NO_RULES });
  atLeast(unread, 901 * 0.16 * 1.2, "unread audio");
  assert.ok(unread.words.startsWith("estimated:"), unread.words);
  const offFal = await falQuote(H3_LIPSYNC, { image_url: IMAGE, audio_url: "https://media.example/voice.wav" }, price, { media, lengths: NO_RULES });
  assert.ok("usd" in offFal && offFal.words.startsWith("estimated:"), JSON.stringify(offFal));
  const read = await falQuote(H3_LIPSYNC, { image_url: IMAGE, audio_url: VOICE, resolution: "1080P" }, price, { media, lengths: NO_RULES });
  atLeast(read, 10 * 0.16, "read audio");
  assert.ok(!read.words.startsWith("estimated:"), read.words);
  // H3 relight never reads its video, so it is always held at its longest, the same figure as before, and estimated.
  const relight = await falQuote("minimax/h3-max/relight", { video_url: MP4 }, { unit: "units", unitPrice: 0.05 }, { media, lengths: NO_RULES });
  atLeast(relight, 15 * 0.08, "relight");
  assert.ok(relight.words.startsWith("estimated: "), relight.words);
});

test("a measured 900 s audio and an unread one hold the same figures; only the unread one is estimated, and both name their units at the base rate, not as seconds", async () => {
  const { falQuote } = await load();
  const media = readers(900);
  const price = { unit: "seconds", unitPrice: 0.05 };
  const job = { image_url: IMAGE, resolution: "1080P" };
  const measured = await falQuote(H3_LIPSYNC, { ...job, audio_url: VOICE }, price, { media, lengths: NO_RULES });
  const unread = await falQuote(H3_LIPSYNC, { ...job, audio_url: MP4 }, price, { media, lengths: NO_RULES });
  // The same figure either way ($0.16 a second × 901 s × 1.2 past 15 s, in units of the $0.05 base): the words, not the
  // figure, say which one is a worst case.
  const figures = ({ words, ...rest }) => rest;
  assert.deepEqual(figures(unread), figures(measured));
  assert.deepEqual([measured.usd, measured.units, measured.unit], [172.992, 3459.84, "seconds"]);
  assert.ok(unread.words.startsWith("estimated: "), unread.words);
  assert.ok(!measured.words.startsWith("estimated:"), measured.words);
  for (const quote of [measured, unread]) {
    assert.match(quote.words, /: 3459\.84 units at \$0\.05 \(its bound's base rate per second\) at most \(\$0\.16 a second /, quote.words);
    assert.doesNotMatch(quote.words, /per second × 3459\.84/, quote.words);
  }
});

test("an audio off fal's media is not read on a server's own fal key: held at the longest, or refused where none is stated", async () => {
  const { falQuote } = await load();
  const read = [];
  const media = async (url) => (read.push(url), silentWav(9.4));
  const elsewhere = "https://media.example/voice.wav";
  atLeast(await falQuote(ALIGN, { audio_url: elsewhere, text: "hi" }, { unit: "units", unitPrice: 0.22 }, { media }), 2.2, "forced alignment");
  assert.match((await falQuote(SCRIBE_2, { audio_url: elsewhere }, { unit: "minutes", unitPrice: 0.008 }, { media })).unpriceable ?? "", /not an https URL on fal\.media/);
  assert.match((await falQuote(KLING_PRO, { image_url: IMAGE }, { unit: "seconds", unitPrice: 0.115 }, { media })).unpriceable ?? "", /names no audio_url/);
  assert.deepEqual(read, []);
});

test("a measured MP3 from another host keeps its format and bytes on upload", async () => {
  const { falMeter } = await load();
  const { bytes } = SAMPLES.mp3Cbr;
  const uploads = [];
  const copy = "https://v3b.fal.media/files/b/up/input.mp3";
  const ask = async (tool, args) => {
    if (tool === "get_pricing") return pricing(0.0125, "minutes")(tool, args);
    assert.equal(tool, "upload_file");
    uploads.push(args);
    return text({ cdn_url: copy });
  };
  const media = async () => bytes;
  const input = { audio_url: "https://media.example/clip" };
  const quote = await falMeter({ media }).quote("run_model", { endpoint_id: CLEAN, input }, ask, signal);
  assert.deepEqual(uploads, [{ file_name: "input.mp3", data: Buffer.from(bytes).toString("base64") }]);
  assert.equal(quote.args.input.audio_url, copy);
  assert.equal(quote.holdUsd, 0.0125);
});

test("on the MCP route an audio on another host is copied to fal's storage, the job leaves naming the copy, and is booked at its hold", async () => {
  const { falMeter } = await load();
  const elsewhere = "https://media.example/voice.wav";
  const ask = async (tool, args) => {
    if (tool === "get_pricing") return pricing(0.008, "minutes")(tool, args);
    assert.equal(tool, "upload_file");
    return text({ cdn_url: "https://v3b.fal.media/files/b/up/input.wav" });
  };
  // 14 s of 4 kHz WAV, under the 64 KB upload_file takes as data.
  const media = async (url) => (assert.equal(url, elsewhere), silentWav(14));
  const quote = await falMeter({ media }).quote("run_model", { endpoint_id: SCRIBE_2, input: { audio_url: elsewhere, keyterms: ["fal"] } }, ask, signal);
  assert.equal(quote.unpriceable, undefined, quote.unpriceable);
  assert.ok(Math.abs(quote.holdUsd - 0.008 * 1.3) < 1e-6, String(quote.holdUsd));
  assert.equal(quote.args.input.audio_url, "https://v3b.fal.media/files/b/up/input.wav", "fal is sent the bytes measured");
  assert.equal(quote.chargeOf(done({ text: "hi", words: [] })), quote.holdUsd, "booked at its hold");
});

// Billed per second or minute of audio or of an output the audio sets, by fal's pricing API, but neither the model page
// nor the OpenAPI (read 2026-12-10) says the billed length is the audio's: a readable audio still leaves them refused.
const unsaid = [
  ["fal-ai/kling-video/v1/pro/ai-avatar", "seconds", 0.115, { image_url: IMAGE }],
  ["fal-ai/demucs", "seconds", 0.0007, {}],
  ["fal-ai/speech-to-text", "seconds", 0.0008, {}],
  ["fal-ai/elevenlabs/voice-changer", "minutes", 0.3, {}],
  ["fal-ai/sam-audio/separate", "units", 0.05, { prompt: "a dog" }],
  ["fal-ai/heygen/avatar4/image-to-video", "seconds", 0.1, { image_url: IMAGE }],
  ["veed/fabric-1.0/fast", "seconds", 0.1, { image_url: IMAGE, resolution: "480p" }],
];
test("an endpoint whose page does not say its billed length is the audio's stays refused, whatever its audio plays", async () => {
  const { falQuote, falPricedBy } = await load();
  for (const [endpoint, unit, unitPrice, job] of unsaid) {
    const quote = await falQuote(endpoint, { ...job, audio_url: VOICE }, { unit, unitPrice }, { media: readers(9.4), lengths: NO_RULES });
    assert.ok("unpriceable" in quote, `${endpoint}: ${JSON.stringify(quote)}`);
    assert.equal(falPricedBy(endpoint), "count", endpoint);
  }
});

// The talking heads priced from their voice (TALKING_HEADS) and those bounded by it (HeyGen Avatar 6, Creatify Aurora)
// make a video whose length follows the voice: held at floor + 1 whole seconds, as its last frame can run past it.
test("a talking head's video is held at the next whole second past its voice, so a voice of exactly 10 s holds 11", async () => {
  const { falQuote } = await load();
  const media = readers(10);
  atLeast(await falQuote("veed/fabric-1.0", { image_url: IMAGE, audio_url: VOICE, resolution: "480p" }, { unit: "seconds", unitPrice: 0.08 }, { media, lengths: NO_RULES }), 11 * 0.08, "Fabric 1.0");
  atLeast(await falQuote("fal-ai/bytedance/omnihuman/v1.5", { image_url: IMAGE, audio_url: VOICE }, { unit: "seconds", unitPrice: 0.16 }, { media, lengths: NO_RULES }), 11 * 0.16, "OmniHuman v1.5");
  atLeast(await falQuote("heygen/avatar-6/image-to-video", { image_url: IMAGE, audio_url: VOICE }, { unit: "units", unitPrice: 1 }, { media, lengths: NO_RULES }), 11 * 0.1, "HeyGen Avatar 6");
  atLeast(await falQuote("fal-ai/creatify/aurora", { image_url: IMAGE, audio_url: VOICE }, { unit: "units", unitPrice: 1 }, { media, lengths: NO_RULES }), 11 * 0.14, "Creatify Aurora");
  // A part second is still that second: 9.4 s holds 10.
  atLeast(await falQuote("veed/fabric-1.0", { image_url: IMAGE, audio_url: VOICE, resolution: "480p" }, { unit: "seconds", unitPrice: 0.08 }, { media: readers(9.4), lengths: NO_RULES }), 10 * 0.08, "Fabric 1.0, 9.4 s");
});

// ElevenLabs speech-to-text ("$0.03 per minute"), audio isolation ("$0.1 per minute") and sync-lipsync v2 ("$3 per
// minute of video"), billed by their input media's length: none of their pages (read 2026-12-10) states fractional or
// per-second billing, so each is held, and settled, in whole minutes rounded up.
test("the per-minute endpoints billed by their input media are held in whole minutes rounded up", async () => {
  const { falQuote, falTable } = await load();
  const media = readers(9.4);
  const quote = (endpoint, input, unitPrice) => falQuote(endpoint, input, { unit: "minutes", unitPrice }, { media, lengths: NO_RULES });
  atLeast(await quote("fal-ai/elevenlabs/speech-to-text", { audio_url: VOICE }, 0.03), 0.03, "speech-to-text, 9.4 s");
  atLeast(await quote("fal-ai/elevenlabs/audio-isolation", { audio_url: VOICE }, 0.1), 0.1, "audio isolation, 9.4 s");
  atLeast(await quote("fal-ai/sync-lipsync/v2", { audio_url: VOICE, video_url: VOICE }, 3), 3, "sync-lipsync v2, 9.4 s");
  atLeast(await falQuote("fal-ai/elevenlabs/speech-to-text", { audio_url: VOICE }, { unit: "minutes", unitPrice: 0.03 }, { media: readers(61), lengths: NO_RULES }), 0.06, "speech-to-text, 61 s");
  const named = new Map(falTable().endpoints.map((entry) => [entry.endpoint, entry.named]));
  for (const endpoint of ["fal-ai/elevenlabs/speech-to-text", "fal-ai/elevenlabs/audio-isolation", "fal-ai/sync-lipsync/v2"]) assert.ok(named.get(endpoint).includes("BILLING_STEP"), endpoint);
});

test("clean audio rounds to seconds before started minutes, only for this endpoint", async () => {
  const { falQuote } = await load();
  for (const [seconds, minutes] of [[0.4, 1], [60, 1], [60.25, 1], [60.499, 1], [60.5, 2], [119.9, 2], [120.4, 2], [120.5, 3], [181, 4], [1800, 30]]) {
    const quote = await falQuote(CLEAN, { audio_url: VOICE }, { unit: "minutes", unitPrice: 0.0125 }, { media: readers(seconds), lengths: NO_RULES });
    assert.equal(quote.units, minutes, String(seconds));
    assert.equal(quote.usd, Number((minutes * 0.0125).toFixed(6)));
    assert.ok(quote.words.includes(`${seconds} s as it plays`));
  }
  const other = await falQuote(SCRIBE_2, { audio_url: VOICE }, { unit: "minutes", unitPrice: 0.008 }, { media: readers(60.25), lengths: NO_RULES });
  assert.equal(other.usd, 0.016);
});
