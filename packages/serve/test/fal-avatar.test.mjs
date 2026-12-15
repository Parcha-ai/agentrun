// The talking heads, lip-syncs and subtitles fal's pricing API states in a bare "units" ($1 each): each is held at the
// most its input lets it cost, from its fal model page's rates. A talking head whose video runs as long as its audio is
// held at that audio's length as it plays, in whole seconds; a lip-sync billed per second of an input video no read can
// time is held at the longest video its OpenAPI takes; VEED's subtitles at the longest video its page takes. Each is
// booked at its hold. get_pricing is faked; no live fal call.
import assert from "node:assert/strict";
import { test } from "node:test";

const load = () => import("../dist/fal-price.js");
const text = (body) => ({ content: [{ type: "text", text: JSON.stringify(body) }] });
const signal = new AbortController().signal;
const pricing = (unitPrice, unit) => async (tool, args) => {
  assert.equal(tool, "get_pricing");
  return { structuredContent: { prices: [{ endpoint_id: args.endpoint_id, unit, unit_price: unitPrice, currency: "USD" }] } };
};
const UNITS = { unit: "units", unitPrice: 1 };
const usd = (n) => Math.round(n * 1e6) / 1e6;

/** A PCM WAV of `seconds` of silence, 4 kHz mono 8-bit: 4,000 bytes a second after its 44-byte header. */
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

const VOICE = "https://v3.fal.media/files/voice.wav";
const IMAGE = "https://v3.fal.media/files/face.png";
const CLIP = "https://v3.fal.media/files/clip.mp4";
// A 7.25 s voice: billed as 8 whole seconds.
const media = (seconds = 7.25) => async (url) => {
  assert.equal(url, VOICE, "only the voice is read");
  return silentWav(seconds);
};

const HEYGEN = "heygen/avatar-6";
// fal's model pages (read 2026-12-10): $0.10 a second at 1080p (the default), $0.145 at 2K; Turbo $0.05 and $0.0875.
const heads = [
  [`${HEYGEN}/image-to-video`, { image_url: IMAGE, audio_url: VOICE }, 0.1],
  [`${HEYGEN}/image-to-video`, { image_url: IMAGE, audio_url: VOICE, resolution: "2k" }, 0.145],
  [`${HEYGEN}/ref-video-to-video`, { video_url: CLIP, audio_url: VOICE, resolution: "1080p" }, 0.1],
  [`${HEYGEN}/identity-to-video`, { avatar: "Aiko", audio_url: VOICE, prompt: "ignored when audio_url is given" }, 0.1],
  [`${HEYGEN}/identity-to-video`, { avatar: "Aiko", audio_url: VOICE, resolution: "2k" }, 0.145],
  [`${HEYGEN}/turbo/image-to-video`, { image_url: IMAGE, audio_url: VOICE }, 0.05],
  [`${HEYGEN}/turbo/ref-video-to-video`, { video_url: CLIP, audio_url: VOICE, resolution: "2k" }, 0.0875],
  [`${HEYGEN}/turbo/identity-to-video`, { avatar: "Aiko", audio_url: VOICE }, 0.05],
  // Creatify Aurora (read 2026-12-10): $0.14 a second at 720p (the default), $0.07 at 480p, rounded up.
  ["fal-ai/creatify/aurora", { image_url: IMAGE, audio_url: VOICE }, 0.14],
  ["fal-ai/creatify/aurora", { image_url: IMAGE, audio_url: VOICE, resolution: "480p" }, 0.07],
];
for (const [endpoint, input, rate] of heads) {
  test(`${endpoint} ${JSON.stringify(input)} is held at its voice's length in whole seconds at $${rate} a second, and booked at it`, async () => {
    const { falQuote, falMeter } = await load();
    const quote = await falQuote(endpoint, input, UNITS, { media: media() });
    assert.ok("usd" in quote, JSON.stringify(quote));
    assert.equal(quote.usd, usd(rate * 8), quote.words);
    assert.equal(quote.unit, "units");
    const metered = await falMeter({ media: media() }).quote("run_model", { endpoint_id: endpoint, input }, pricing(0.05, "units"), signal);
    assert.equal(metered.unpriceable, undefined, metered.unpriceable);
    assert.equal(metered.holdUsd, usd(rate * 8), "get_pricing's rate under $1 a unit never lowers the hold");
    const done = text({ request_id: "00000000-0000-4000-8000-0000000000c1", status: "completed", result: { video: { url: "https://v3.fal.media/files/out.mp4" } } });
    assert.equal(metered.chargeOf(done), usd(rate * 8), "booked at its hold");
  });
}

test("a talking head's voice of a whole number of seconds is held at the next whole second past it", async () => {
  // A video's last frame can run past the audio: 10.000 s of voice may make a video fal bills at 11 s, so it holds 11.
  const { falQuote } = await load();
  const quote = await falQuote(`${HEYGEN}/image-to-video`, { image_url: IMAGE, audio_url: VOICE }, UNITS, { media: media(10) });
  assert.equal(quote.usd, 1.1, quote.words);
});

test("a talking head is scaled up when get_pricing states more than $1 a unit, never down", async () => {
  const { falQuote } = await load();
  const quote = await falQuote("fal-ai/creatify/aurora", { image_url: IMAGE, audio_url: VOICE }, { unit: "units", unitPrice: 2 }, { media: media() });
  assert.equal(quote.usd, usd(0.14 * 8 * 2), quote.words);
});

const refusedHeads = [
  // A script spoken in a HeyGen voice runs as long as the speech it makes, and the prompt has no maximum length.
  [`${HEYGEN}/identity-to-video`, { avatar: "Aiko", prompt: "Hello there", voice: "Ivy" }, /prompt/],
  [`${HEYGEN}/turbo/identity-to-video`, { avatar: "Aiko", prompt: "Hello there" }, /prompt/],
  [`${HEYGEN}/image-to-video`, { image_url: IMAGE }, /audio_url/],
  [`${HEYGEN}/image-to-video`, { image_url: IMAGE, audio_url: VOICE, resolution: "4k" }, /resolution "4k"/],
  ["fal-ai/creatify/aurora", { image_url: IMAGE, audio_url: VOICE, resolution: "1080p" }, /resolution "1080p"/],
  // Read on fal's own media alone (falQuote, as a server's own fal key reads it).
  [`${HEYGEN}/image-to-video`, { image_url: IMAGE, audio_url: "https://files.example/voice.wav" }, /not an https URL on fal\.media/],
];
for (const [endpoint, input, why] of refusedHeads) {
  test(`${endpoint} ${JSON.stringify(input)} is refused unsent`, async () => {
    const { falQuote } = await load();
    const quote = await falQuote(endpoint, input, UNITS, { media: media() });
    assert.ok("unpriceable" in quote, JSON.stringify(quote));
    assert.match(quote.unpriceable, why);
  });
}

test("a talking head whose voice's length can't be read is refused, never held at a guess", async () => {
  const { falQuote } = await load();
  const quote = await falQuote(`${HEYGEN}/image-to-video`, { image_url: IMAGE, audio_url: VOICE }, UNITS, { media: async () => new TextEncoder().encode("<html></html>") });
  assert.match(quote.unpriceable ?? "", /could not be read/);
});

test("a talking head's voice on another host is copied to fal's storage on the MCP route, and the job leaves naming the copy", async () => {
  const { falMeter } = await load();
  const elsewhere = "https://media.example/voice.wav";
  const wav = silentWav(3);
  const ask = async (tool, args) => {
    if (tool === "get_pricing") return pricing(1, "units")(tool, args);
    assert.equal(tool, "upload_file");
    return text({ url: "https://v3.fal.media/files/up/voice.wav" });
  };
  const quote = await falMeter({ media: async (url) => (assert.equal(url, elsewhere), wav) }).quote("run_model", { endpoint_id: `${HEYGEN}/turbo/image-to-video`, input: { image_url: IMAGE, audio_url: elsewhere } }, ask, signal);
  assert.equal(quote.unpriceable, undefined, quote.unpriceable);
  assert.equal(quote.holdUsd, 0.2, "3 s of voice, held at 4 s as its video's last frame can run past the audio");
  assert.equal(quote.args?.input.audio_url, "https://v3.fal.media/files/up/voice.wav");
});

const KLING = "fal-ai/kling-video/lipsync";
test("Kling's lip-syncs are held at the longest input video their OpenAPI takes, at $0.014 a second in 5-second steps", async () => {
  const { falQuote, falMeter } = await load();
  // audio-to-video takes a 2 to 10 s video; text-to-video a 2 to 60 s one. The video's length is not read (an mp4's is
  // only its header's), so the job is held at the longest, whatever the video or audio it names.
  const a2v = await falQuote(`${KLING}/audio-to-video`, { video_url: CLIP, audio_url: VOICE }, UNITS);
  assert.equal(a2v.usd, 0.14, a2v.words);
  const t2v = await falQuote(`${KLING}/text-to-video`, { video_url: CLIP, text: "Hello there", voice_id: "uk_man2" }, UNITS);
  assert.equal(t2v.usd, 0.84, t2v.words);
  const metered = await falMeter().quote("run_model", { endpoint_id: `${KLING}/text-to-video`, input: { video_url: CLIP, text: "Hello", voice_id: "uk_man2", voice_speed: 0.8 } }, pricing(0.014, "units"), signal);
  assert.equal(metered.holdUsd, 0.84);
  assert.equal(metered.chargeOf(text({ request_id: "00000000-0000-4000-8000-0000000000c2", status: "completed", result: { video: { url: CLIP } } })), 0.84, "booked at its hold");
});

const SUBTITLES = "veed/subtitles";
// fal's model page (read 2026-12-10): $0.10 a minute of input video, ×2 above 1080p, ×2 for a dynamic preset, plus a
// flat $0.20 a minute with a translation_language; at most 2 hours of video at up to 1080p, 1 hour above.
const subtitles = [
  [{ preset: "simple" }, 12],
  [{ preset: "glass" }, 24],
  [{ preset: "simple", translation_language: "de-DE" }, 36],
  [{ preset: "backdrop2", translation_language: "es-ES" }, 48],
  [{ preset: "karl", translation_language: null }, 12],
];
for (const [settings, want] of subtitles) {
  test(`veed/subtitles ${JSON.stringify(settings)} is held at the longest video its page takes, $${want}`, async () => {
    const { falQuote } = await load();
    const quote = await falQuote(SUBTITLES, { video_url: CLIP, ...settings }, UNITS);
    assert.ok("usd" in quote, JSON.stringify(quote));
    assert.equal(quote.usd, want, quote.words);
  });
}
test("veed/subtitles with no preset, or one its page names no tier for, is refused", async () => {
  const { falQuote } = await load();
  assert.match((await falQuote(SUBTITLES, { video_url: CLIP }, UNITS)).unpriceable ?? "", /preset/);
  assert.match((await falQuote(SUBTITLES, { video_url: CLIP, preset: "neon" }, UNITS)).unpriceable ?? "", /preset "neon"/);
});

test("VEED Lipsync v2 stays refused: its output's length is set by media no read can time, with no maximum stated", async () => {
  const { falQuote, falPricedBy } = await load();
  const quote = await falQuote("veed/lipsync/v2", { video_url: CLIP, audio_url: VOICE }, { unit: "units", unitPrice: 0.07 }, { media: media() });
  assert.ok("unpriceable" in quote, JSON.stringify(quote));
  assert.equal(falPricedBy("veed/lipsync/v2"), "count", "not bounded: as a video model, it is not offered");
});

test("each bounded model is listed as priced by the most its input lets it cost; a bound in another unit than fal's is refused", async () => {
  const { falQuote, falPricedBy, BOUNDED_BY } = await load();
  const { offerOf } = await import("../dist/fal-catalog.js");
  const ids = [
    ...["identity-to-video", "image-to-video", "ref-video-to-video", "turbo/identity-to-video", "turbo/image-to-video", "turbo/ref-video-to-video"].map((path) => `${HEYGEN}/${path}`),
    `${KLING}/audio-to-video`, `${KLING}/text-to-video`, "fal-ai/creatify/aurora", SUBTITLES,
  ];
  for (const id of ids) {
    assert.deepEqual(falPricedBy(id), { length: BOUNDED_BY }, id);
    assert.equal(offerOf({ id, name: id, category: "video-to-video" })?.priced_by, "length", id);
  }
  assert.equal(offerOf({ id: "veed/lipsync/v2", name: "VEED Lipsync", category: "video-to-video" }), undefined);
  const seconds = await falQuote(`${HEYGEN}/image-to-video`, { image_url: IMAGE, audio_url: VOICE }, { unit: "seconds", unitPrice: 0.1 }, { media: media() });
  assert.match(seconds.unpriceable ?? "", /decided per unit/);
});
