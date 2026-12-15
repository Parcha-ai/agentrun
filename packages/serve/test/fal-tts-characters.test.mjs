// Text-to-speech on fal billed per 1000 characters: each endpoint's billed text is named from its OpenAPI and model
// page (read 2026-12-10), not read from a `text` field every endpoint is assumed to have. Kokoro and MiniMax Speech
// 2.6/2.8 speak a `prompt`, Async a `transcript`, F5-TTS a `gen_text`, Gemini TTS a prompt or a dialogue's turns with
// their style; a field that steers the speech (an instruction, a reference transcript, the text around it) is counted
// too, and MiniMax counts a CJK character as two. No page states how a part of 1000 is billed, so a count is held in
// whole thousands, rounded up. An endpoint billed per 1000 characters that the table does not name is refused.
// get_pricing is faked; no live fal call.
import assert from "node:assert/strict";
import { test } from "node:test";

const load = () => import("../dist/fal-price.js");
const signal = new AbortController().signal;
const near = (actual, expected, what) => assert.ok(Math.abs(actual - expected) < 1e-9, `${what}: ${actual} is not ${expected}`);
const per1000 = (unitPrice) => ({ unit: "1000 characters", unitPrice });
const a = (n) => "a".repeat(n);
const KOKORO = ["american-english", "brazilian-portuguese", "british-english", "french", "hindi", "italian", "japanese", "mandarin-chinese", "spanish"].map((language) => `fal-ai/kokoro/${language}`);
const MINIMAX = ["2.6-hd", "2.6-turbo", "2.8-hd", "2.8-turbo"].map((model) => `fal-ai/minimax/speech-${model}`);
const GEMINI_38 = ["google/gemini-3.8-flash-tts", "google/gemini-3.8-flash-lite-tts"];

const priced = [
  ...KOKORO.map((endpoint) => [endpoint, { prompt: a(1500), voice: "af_heart" }, 0.02, 1500]),
  // A pause marker and an interjection are characters of the prompt; a CJK character (and a full-width comma) counts two.
  ...MINIMAX.map((endpoint) => [endpoint, { prompt: "Hello <#0.5#> world" }, 0.1, 19]),
  ...MINIMAX.map((endpoint) => [endpoint, { prompt: "你好，世界ok" }, 0.06, 12]),
  // Gemini 3.1 Flash TTS: the prompt, the style_instructions prepended to it, and each speaker's alias.
  ["fal-ai/gemini-3.1-flash-tts", { prompt: a(1000), style_instructions: a(500), speakers: [{ voice: "Charon", speaker_id: "Host" }, { voice: "Kore", speaker_id: "Dr" }] }, 0.05, 1506],
  ["fal-ai/gemini-3.1-flash-tts", { prompt: a(1000), style_instructions: null }, 0.05, 1000],
  // Gemini 3.8: a single speaker's prompt, or a dialogue's turns (each turn's text, speaker and style), its speakers'
  // aliases and the style that applies to all.
  ...GEMINI_38.map((endpoint) => [endpoint, { prompt: a(2000), style_instructions: "calm" }, 0.03, 2004]),
  ...GEMINI_38.map((endpoint) => [
    endpoint,
    { turns: [{ speaker_id: "A", text: a(300), style_instructions: "calm" }, { speaker_id: "B", text: a(200) }], speakers: [{ speaker_id: "A", voice: "Kore" }, { speaker_id: "B", voice: "Puck" }], style_instructions: a(10) },
    0.045,
    518,
  ]),
  ["async/tts-pro/v1.0", { transcript: a(2000), voice: { mode: "id", id: "x" } }, 0.01, 2000],
  // F5-TTS: the text it speaks and the reference audio's transcript, when given.
  ["fal-ai/f5-tts", { gen_text: a(1000), ref_text: a(200), ref_audio_url: "https://v3.fal.media/files/r.wav", model_type: "F5-TTS" }, 0.05, 1200],
  ["fal-ai/f5-tts", { gen_text: a(1000), ref_audio_url: "https://v3.fal.media/files/r.wav", model_type: "F5-TTS" }, 0.05, 1000],
  // Chatterbox HD speaks its OpenAPI's default text, 269 characters, when a job leaves text out.
  ["resemble-ai/chatterboxhd/text-to-speech", {}, 0.04, 269],
  ["resemble-ai/chatterboxhd/text-to-speech", { text: a(500) }, 0.04, 500],
  // Endpoints that already priced from `text`, now named with every field that steers the speech.
  ["fal-ai/qwen-3-tts/voice-design/1.7b", { text: a(100), prompt: a(50) }, 0.099, 150],
  ["fal-ai/qwen-3-tts/text-to-speech/1.7b", { text: a(100), prompt: a(20), reference_text: a(30) }, 0.099, 150],
  ["alibaba/qwen-audio-3.1-tts/plus", { text: a(1000), instruction: a(1000) }, 0.06, 2000],
  ["fal-ai/bytedance/seed-speech/tts/v2", { text: a(100), voice_instruction: a(40) }, 0.06, 140],
  ["fal-ai/elevenlabs/tts/multilingual-v2", { text: a(500), previous_text: a(300), next_text: a(200) }, 0.1, 1000],
  ["fal-ai/elevenlabs/tts/eleven-v3", { text: a(500), voice: "Aria" }, 0.1, 500],
  ["fal-ai/elevenlabs/text-to-dialogue/eleven-v3", { inputs: [{ text: a(100), voice: "Aria" }, { text: a(400), voice: "Bill" }] }, 0.2, 500],
  ["fal-ai/minimax/speech-02-hd", { text: "你好ab" }, 0.1, 6],
];

for (const [endpoint, input, unitPrice, characters] of priced) {
  test(`${endpoint} is priced by the ${characters} characters of ${Object.keys(input).join(", ") || "its default text"}`, async () => {
    const { falQuote, falPricedBy } = await load();
    assert.equal(falPricedBy(endpoint), "count");
    const quote = await falQuote(endpoint, input, per1000(unitPrice));
    assert.ok("usd" in quote, quote.unpriceable);
    const thousands = Math.ceil(characters / 1000);
    assert.equal(quote.units, thousands, quote.words);
    near(quote.usd, Math.round(unitPrice * thousands * 1e6) / 1e6, quote.words);
    assert.match(quote.words, new RegExp(`the ${characters} characters of .*, held in whole thousands`));
  });
}

test("the meter holds a Kokoro job by its prompt and books it at that hold", async () => {
  const { falMeter } = await load();
  const ask = async (tool, args) => ({ structuredContent: { prices: [{ endpoint_id: args.endpoint_id, unit: "1000 characters", unit_price: 0.02, currency: "USD" }] } });
  const metered = await falMeter().quote("run_model", { endpoint_id: "fal-ai/kokoro/french", input: { prompt: a(2500), voice: "ff_siwis" } }, ask, signal);
  assert.equal(metered.unpriceable, undefined, metered.unpriceable);
  // 2500 characters: 3 thousands begun, at $0.02.
  assert.equal(metered.holdUsd, 0.06);
  const done = { content: [{ type: "text", text: JSON.stringify({ request_id: "00000000-0000-4000-8000-0000000000e1", status: "completed", result: { audio: { url: "https://v3.fal.media/files/o.wav" } } }) }] };
  assert.equal(metered.chargeOf(done), 0.06);
});

test("a job whose billed text is missing or not text is refused, never priced at the characters of another field", async () => {
  const { falQuote } = await load();
  for (const [endpoint, input] of [
    ["fal-ai/kokoro/french", { voice: "ff_siwis" }],
    ["fal-ai/kokoro/french", { prompt: 42, voice: "ff_siwis" }],
    ["fal-ai/kokoro/american-english", {}],
    ["fal-ai/kokoro/american-english", { prompt: "" }],
    ["fal-ai/elevenlabs/tts/eleven-v3", { text: "" }],
    ["fal-ai/kokoro/french", { text: a(10), voice: "ff_siwis" }],
    ["fal-ai/minimax/speech-2.8-hd", { text: a(10) }],
    ["async/tts-pro/v1.0", { text: a(10), voice: {} }],
    ["fal-ai/f5-tts", { gen_text: a(10), ref_text: 7 }],
    ["fal-ai/gemini-3.1-flash-tts", { prompt: a(10), speakers: "Host" }],
    ["google/gemini-3.8-flash-tts", { style_instructions: "calm" }],
    ["google/gemini-3.8-flash-tts", { turns: "A: hello" }],
    ["google/gemini-3.8-flash-tts", { turns: [{ speaker_id: "A" }] }],
    ["google/gemini-3.8-flash-lite-tts", { turns: [{ speaker_id: "A", text: 5 }] }],
    ["fal-ai/qwen-3-tts/voice-design/1.7b", { text: a(10), prompt: ["x"] }],
  ]) {
    const quote = await falQuote(endpoint, input, per1000(0.05));
    assert.ok("unpriceable" in quote, `${endpoint} ${JSON.stringify(input)}: ${JSON.stringify(quote)}`);
  }
});

test("an endpoint billed per 1000 characters that the table does not name is refused, never counted from its `text`", async () => {
  const { falQuote, unitsBefore } = await load();
  const quote = await falQuote("fal-ai/some-new-tts", { text: a(100) }, per1000(0.05));
  assert.match(quote.unpriceable ?? "", /no counted field named for this endpoint/);
  assert.match(unitsBefore("fal-ai/some-new-tts", "1000 characters", { inputs: [{ text: a(10) }] }).unknown ?? "", /no counted field named/);
});

// fal's catalog's endpoints billed per 1000 characters (read 2026-12-10): the 24 that priced from their `text` before
// the table, and the 19 it names a field for.
const ALREADY = ["alibaba/qwen-audio-3-tts", "alibaba/qwen-audio-3.1-tts/plus", "bytedance/seed-tts/v3", "elevenlabs/tts/eleven-v4", "elevenlabs/tts/eleven-v4-turbo", "fal-ai/bytedance/seed-speech/tts/v2", "fal-ai/chatterbox/text-to-speech", "fal-ai/chatterbox/text-to-speech/multilingual", "fal-ai/elevenlabs/text-to-dialogue/eleven-v3", "fal-ai/elevenlabs/tts/eleven-v3", "fal-ai/elevenlabs/tts/multilingual-v2", "fal-ai/elevenlabs/tts/turbo-v2.5", "fal-ai/inworld-tts", "fal-ai/minimax/preview/speech-2.5-hd", "fal-ai/minimax/preview/speech-2.5-turbo", "fal-ai/minimax/speech-02-hd", "fal-ai/minimax/speech-02-turbo", "fal-ai/orpheus-tts", "fal-ai/qwen-3-tts/text-to-speech/0.6b", "fal-ai/qwen-3-tts/text-to-speech/1.7b", "fal-ai/qwen-3-tts/voice-design/1.7b", "heygen/heygen-voice", "heygen/heygen-voice/turbo", "xai/tts/v1"];
const NAMED_NOW = [...KOKORO, ...MINIMAX, ...GEMINI_38, "fal-ai/gemini-3.1-flash-tts", "async/tts-pro/v1.0", "fal-ai/f5-tts", "resemble-ai/chatterboxhd/text-to-speech"];

test("every catalog endpoint billed per 1000 characters is named, so none that priced before is refused now", async () => {
  const { falQuote } = await load();
  assert.equal(ALREADY.length, 24);
  assert.equal(NAMED_NOW.length, 19);
  for (const endpoint of ALREADY) {
    const input = endpoint === "fal-ai/elevenlabs/text-to-dialogue/eleven-v3" ? { inputs: [{ text: a(1200), voice: "Aria" }] } : { text: a(1200) };
    const quote = await falQuote(endpoint, input, per1000(0.1));
    assert.ok("usd" in quote, `${endpoint}: ${quote.unpriceable}`);
    assert.equal(quote.units, 2, endpoint);
  }
});

test("Kotoba TTS, billed per 1000 UTF-8 bytes over a websocket with no input schema, stays refused", async () => {
  const { falQuote } = await load();
  const quote = await falQuote("kotoba-technologies/kotoba-tts/v2/tts/ws", { text: a(10) }, { unit: "1000 UTF-8 bytes", unitPrice: 0.015 });
  assert.match(quote.unpriceable ?? "", /1000 UTF-8 bytes/);
});

test("falTable names every endpoint whose billed text is named, in 1000 characters", async () => {
  const { falTable } = await load();
  const named = new Map(falTable().endpoints.map((entry) => [entry.endpoint, entry]));
  for (const endpoint of [...ALREADY, ...NAMED_NOW]) {
    assert.deepEqual(named.get(endpoint)?.units, ["1000 characters"], endpoint);
    assert.ok(named.get(endpoint)?.named.includes("SPOKEN_TEXT"), endpoint);
  }
});
