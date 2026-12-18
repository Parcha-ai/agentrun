// fal answers audio in more formats than mp3, wav, ogg and m4a: veed/clean-audio answers FLAC, mmaudio's example is FLAC,
// and many speech and sound models offer FLAC, Opus or AAC as a format choice. A job's collection saves each by its bytes
// (fal-gateway.ts, web-save.ts bySignature): FLAC by its "fLaC" marker, Opus in Ogg as an .ogg, AAC in ADTS frames as an
// .aac. A type fal declares under another name (audio/x-flac, audio/x-wav, image/jpg) names the same extension, so an
// output at a URL with no extension still saves. Bytes with no such signature stay unsaved, and an SVG is never fetched.
// web_save, where the run names the path, takes the same formats and keeps every check; the run's files serve them inline.
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { falJob } from "../dist/fal-gateway.js";
import { extensionOf, INLINE_TYPES, typeOf } from "../dist/file-types.js";
import { webSave, webSaveTool } from "../dist/web-save.js";
import { localWorkspace } from "../dist/workspace/index.js";
import { AUDIO } from "./fixtures/audio-samples.mjs";
import { SAMPLES } from "./fixtures/media-samples.mjs";

const MODEL = "veed/clean-audio";
const REQUEST = "5d1c2b3a-4e5f-4a6b-8c7d-9e0f1a2b3c4d";
const MP3 = SAMPLES.mp3Cbr.bytes;
const WAV = SAMPLES.wav.bytes;
const M4A = SAMPLES.m4a.bytes;
const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 16, ...new TextEncoder().encode("JFIF"), 0, 1, 1, 0, 0, 1, 0, 1, 0, 0, 0xff, 0xd9]);
const HTML = new TextEncoder().encode("<!doctype html><title>not audio</title>");
const SVG = new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');

/** Collect the finished job, fal answering one audio output at `url` declared `declared` (none: no content_type), its
 *  file host serving `bytes` as `served`. `root` is the run's folder, kept across collections when given. */
async function collect({ url, declared, served, bytes, root = mkdtempSync(join(tmpdir(), "fal-output-audio-")) }) {
  const downloads = [];
  const lines = [];
  const answer = await falJob({ model: MODEL, request_id: REQUEST }, {
    route: "gateway", base: "https://gateway.example", key: () => "run-key", models: [MODEL], deadlineMs: 0,
    work: localWorkspace(root), log: (line) => lines.push(line),
    guard: {
      lookup: async (name) => {
        if (name === "cdn.example") return ["93.184.216.40"];
        throw Object.assign(new Error(`getaddrinfo ENOTFOUND ${name}`), { code: "ENOTFOUND" });
      },
      fetchImpl: async (asked) => (downloads.push(asked.href), new Response(bytes, { status: 200, headers: { "content-type": served } })),
    },
    fetch: async (asked, init) => {
      assert.equal(init.method, "GET");
      if (asked.endsWith(`/requests/${REQUEST}/status`)) return Response.json({ status: "COMPLETED" });
      assert.ok(asked.endsWith(`/requests/${REQUEST}`), asked);
      return Response.json({ audio: { url, ...(declared === undefined ? {} : { content_type: declared }), file_name: "audio" } });
    },
  });
  const media = join(root, "media");
  const files = (() => { try { return readdirSync(media); } catch { return []; } })();
  return { answer, lines, root, downloads, files, read: (name) => new Uint8Array(readFileSync(join(media, name))) };
}

const saved = (answer) => answer.files.map(({ path, content_type }) => [path, content_type]);

test("FLAC fal declares audio/flac saves as a .flac served audio/flac, its bytes unchanged", async () => {
  const { answer, files, read, lines } = await collect({ url: "https://cdn.example/files/clean.flac", declared: "audio/flac", served: "audio/flac", bytes: AUDIO.flac });
  assert.equal(answer.ok, true, JSON.stringify(answer));
  assert.deepEqual(saved(answer), [[`media/fal-${REQUEST}-1.flac`, "audio/flac"]]);
  assert.equal(answer.unsaved, undefined, JSON.stringify(answer.unsaved));
  assert.deepEqual(files, [`fal-${REQUEST}-1.flac`]);
  assert.deepEqual(read(files[0]), AUDIO.flac);
  assert.deepEqual(lines.filter((line) => /by its bytes/.test(line)), []);
});

test("FLAC declared audio/x-flac at a URL with no extension, served untyped, saves as a .flac", async () => {
  const { answer, files } = await collect({ url: "https://cdn.example/files/clean", declared: "audio/x-flac", served: "application/octet-stream", bytes: AUDIO.flac });
  assert.deepEqual(saved(answer), [[`media/fal-${REQUEST}-1.flac`, "audio/flac"]]);
  assert.deepEqual(files, [`fal-${REQUEST}-1.flac`]);
});

test("a .flac URL fal gives no type saves as a .flac", async () => {
  const { answer } = await collect({ url: "https://cdn.example/files/clean.flac", served: "audio/flac", bytes: AUDIO.flac });
  assert.deepEqual(saved(answer), [[`media/fal-${REQUEST}-1.flac`, "audio/flac"]]);
});

test("bytes fal declares FLAC that are an MP3 save as the MP3 they are, and the log says what was overruled", async () => {
  const { answer, files, lines } = await collect({ url: "https://cdn.example/files/clean.flac", declared: "audio/flac", served: "audio/flac", bytes: MP3 });
  assert.deepEqual(saved(answer), [[`media/fal-${REQUEST}-1.mp3`, "audio/mpeg"]]);
  assert.deepEqual(files, [`fal-${REQUEST}-1.mp3`]);
  assert.equal(lines.filter((line) => /saved as audio\/mpeg by its bytes: fal declared audio\/flac/.test(line)).length, 1, lines.join("\n"));
});

for (const [declared, url, served] of [
  ["audio/opus", "https://cdn.example/files/voice.opus", "audio/opus"],
  ["audio/ogg; codecs=opus", "https://cdn.example/files/voice", "application/octet-stream"],
  [undefined, "https://cdn.example/files/voice.opus", "audio/ogg"],
]) {
  test(`Opus in Ogg (declared ${declared ?? "nothing"}, at ${url.slice(url.lastIndexOf("/") + 1)}) saves as an .ogg served audio/ogg`, async () => {
    const { answer, files, read } = await collect({ url, declared, served, bytes: AUDIO.opus });
    assert.deepEqual(saved(answer), [[`media/fal-${REQUEST}-1.ogg`, "audio/ogg"]], JSON.stringify(answer));
    assert.deepEqual(files, [`fal-${REQUEST}-1.ogg`]);
    assert.deepEqual(read(files[0]), AUDIO.opus);
  });
}

test("Opus fal declares with no Ogg framing (bare OpusHead and packets) is refused, and nothing is saved", async () => {
  const bare = AUDIO.opus.subarray(28);
  assert.equal(new TextDecoder().decode(bare.subarray(0, 8)), "OpusHead");
  const { answer, files } = await collect({ url: "https://cdn.example/files/voice.opus", declared: "audio/opus", served: "audio/opus", bytes: bare });
  assert.deepEqual(answer.files, []);
  assert.equal(answer.unsaved.length, 1);
  assert.match(answer.unsaved[0].refused, /refused: the host says audio\/ogg, but the bytes are not audio\/ogg/);
  assert.deepEqual(files, []);
});

for (const declared of ["audio/aac", "audio/x-aac", "audio/aacp"]) {
  test(`AAC in ADTS frames declared ${declared} saves as an .aac served audio/aac`, async () => {
    const { answer, files, read } = await collect({ url: "https://cdn.example/files/sfx", declared, served: declared, bytes: AUDIO.aac });
    assert.deepEqual(saved(answer), [[`media/fal-${REQUEST}-1.aac`, "audio/aac"]], JSON.stringify(answer));
    assert.deepEqual(read(files[0]), AUDIO.aac);
  });
}

test("an MP3 frame stays an MP3 and ADTS stays AAC, whichever of the two fal declared: the sync's layer bits tell them apart", async () => {
  assert.equal(MP3[0] === 0xff && (MP3[1] & 0x06) !== 0, true, "the MP3 sample starts with a frame sync, not an ID3 tag");
  const mp3 = await collect({ url: "https://cdn.example/files/sfx.aac", declared: "audio/aac", served: "audio/aac", bytes: MP3 });
  assert.deepEqual(saved(mp3.answer), [[`media/fal-${REQUEST}-1.mp3`, "audio/mpeg"]]);
  const plain = await collect({ url: "https://cdn.example/files/sfx.mp3", declared: "audio/mpeg", served: "audio/mpeg", bytes: MP3 });
  assert.deepEqual(saved(plain.answer), [[`media/fal-${REQUEST}-1.mp3`, "audio/mpeg"]]);
  const aac = await collect({ url: "https://cdn.example/files/sfx.mp3", declared: "audio/mpeg", served: "audio/mpeg", bytes: AUDIO.aac });
  assert.deepEqual(saved(aac.answer), [[`media/fal-${REQUEST}-1.aac`, "audio/aac"]]);
});

for (const [what, bytes, declared] of [
  ["three bytes of a FLAC marker", new TextEncoder().encode("fLa"), "audio/flac"],
  ["an ADTS sync cut before its header ends", AUDIO.aac.subarray(0, 6), "audio/aac"],
  ["an ADTS sync with a reserved sampling rate", new Uint8Array([0xff, 0xf1, 0x3c, 0x40, 0x2d, 0x9f, 0xfc]), "audio/aac"],
  ["three bytes of an Ogg page", new TextEncoder().encode("Ogg"), "audio/opus"],
  ["an empty body", new Uint8Array(0), "audio/flac"],
  ["a page fal calls FLAC", HTML, "audio/flac"],
]) {
  test(`${what}, declared ${declared}, is refused and nothing is saved`, async () => {
    const { answer, files } = await collect({ url: "https://cdn.example/files/out", declared, served: declared, bytes });
    assert.deepEqual(answer.files, [], JSON.stringify(answer));
    assert.equal(answer.unsaved.length, 1);
    assert.match(answer.unsaved[0].refused ?? answer.unsaved[0].error, /refused|not saved/);
    assert.deepEqual(files, []);
  });
}

for (const [declared, bytes, extension, type] of [
  ["audio/x-wav", WAV, "wav", "audio/wav"],
  ["audio/wave", WAV, "wav", "audio/wav"],
  ["audio/mp3", MP3, "mp3", "audio/mpeg"],
  ["audio/x-m4a", M4A, "m4a", "audio/mp4"],
  ["image/jpg", JPEG, "jpg", "image/jpeg"],
  ["AUDIO/FLAC; rate=8000", AUDIO.flac, "flac", "audio/flac"],
]) {
  test(`${declared} at a URL with no extension saves as a .${extension}: a type's other names name its extension`, async () => {
    const { answer, files } = await collect({ url: "https://cdn.example/files/out", declared, served: "application/octet-stream", bytes });
    assert.deepEqual(saved(answer), [[`media/fal-${REQUEST}-1.${extension}`, type]], JSON.stringify(answer));
    assert.deepEqual(files, [`fal-${REQUEST}-1.${extension}`]);
  });
}

for (const url of ["https://cdn.example/files/logo.svg", "https://cdn.example/files/logo"]) {
  test(`an SVG fal declares image/svg+xml (at ${url.slice(url.lastIndexOf("/") + 1)}) stays unsaved and is never downloaded`, async () => {
    const { answer, files, downloads } = await collect({ url, declared: "image/svg+xml", served: "image/svg+xml", bytes: SVG });
    assert.deepEqual(answer.files, []);
    assert.match(answer.unsaved[0].refused, /^not saved: fal says it is image\/svg\+xml/);
    assert.deepEqual([files, downloads], [[], []]);
  });
}

test("collecting the job again keeps the .flac the first collection saved: one download", async () => {
  const first = await collect({ url: "https://cdn.example/files/clean.flac", declared: "audio/flac", served: "audio/flac", bytes: AUDIO.flac });
  const again = await collect({ url: "https://cdn.example/files/clean.flac", declared: "audio/flac", served: "audio/flac", bytes: AUDIO.flac, root: first.root });
  assert.deepEqual(again.answer.files.map(({ path, kept }) => [path, kept]), [[`media/fal-${REQUEST}-1.flac`, true]]);
  assert.deepEqual([first.downloads.length, again.downloads.length], [1, 0]);
});

/** web_save of `bytes` served as `type` at `path`, in a fresh run folder: its answer, and the files it left. */
async function webSaved(path, bytes, type) {
  const root = mkdtempSync(join(tmpdir(), "web-save-audio-"));
  const url = `https://cdn.example/${path.slice(path.lastIndexOf("/") + 1)}`;
  const guard = {
    lookup: async () => ["93.184.216.40"],
    fetchImpl: async (asked) => (asked.href === url ? new Response(bytes, { status: 200, headers: { "content-type": type } }) : new Response("Not here.", { status: 404 })),
  };
  const answer = await webSave({ url, path }, localWorkspace(root), guard);
  return { answer, left: (() => { try { return readdirSync(join(root, "media")); } catch { return []; } })() };
}

for (const [path, bytes, type, answered] of [
  ["media/clean.flac", AUDIO.flac, "audio/flac", "audio/flac"],
  ["media/clean.flac", AUDIO.flac, "audio/x-flac", "audio/flac"],
  ["media/sfx.aac", AUDIO.aac, "audio/aac", "audio/aac"],
  ["media/sfx.aac", AUDIO.aac, "audio/x-aac", "audio/aac"],
  ["media/voice.ogg", AUDIO.opus, "audio/opus", "audio/ogg"],
  ["media/voice.opus", AUDIO.opus, "audio/opus", "audio/ogg"],
  ["media/voice.opus", AUDIO.opus, "application/octet-stream", "audio/ogg"],
]) {
  test(`web_save keeps ${type} at ${path} as ${answered} when the bytes agree`, async () => {
    const { answer } = await webSaved(path, bytes, type);
    assert.equal(answer.ok, true, JSON.stringify(answer));
    assert.deepEqual([answer.path, answer.content_type], [path, answered]);
  });
}

for (const [path, bytes, type, words] of [
  ["media/clean.flac", MP3, "audio/flac", /the host says audio\/flac, but the bytes are audio\/mpeg/],
  ["media/clean.flac", HTML, "audio/flac", /the host says audio\/flac, but the bytes are not audio\/flac/],
  ["media/clean.flac", AUDIO.opus, "application/octet-stream", /the path's extension \.flac is audio\/flac, but the bytes are audio\/ogg/],
  ["media/voice.mp3", AUDIO.flac, "audio/mpeg", /the host says audio\/mpeg, but the bytes are audio\/flac/],
  ["media/sfx.mp3", AUDIO.aac, "audio/mpeg", /the host says audio\/mpeg, but the bytes are audio\/aac/],
  ["media/sfx.aac", MP3, "audio/aac", /the host says audio\/aac, but the bytes are audio\/mpeg/],
  ["media/voice.opus", AUDIO.opus.subarray(28), "audio/opus", /the host says audio\/ogg, but the bytes are not audio\/ogg/],
]) {
  test(`web_save refuses ${type} at ${path} when the bytes are another type or none, leaving nothing`, async () => {
    const { answer, left } = await webSaved(path, bytes, type);
    assert.equal(answer.ok, false, JSON.stringify(answer));
    assert.match(answer.refused, words);
    assert.deepEqual(left, []);
  });
}

test("the run's files serve .flac, .aac and .opus inline as audio, and web_save's description names them", () => {
  assert.deepEqual(["a.flac", "A.FLAC", "a.aac", "a.opus", "a.ogg"].map(typeOf), ["audio/flac", "audio/flac", "audio/aac", "audio/ogg", "audio/ogg"]);
  for (const type of ["audio/flac", "audio/aac", "audio/ogg"]) assert.equal(INLINE_TYPES.has(type), true, type);
  // An Ogg file is still saved as an .ogg, whichever name it came under.
  assert.deepEqual(["audio/flac", "audio/aac", "audio/ogg"].map(extensionOf), ["flac", "aac", "ogg"]);
  assert.equal(typeOf("logo.svg"), undefined);
  const { description } = webSaveTool(() => localWorkspace(mkdtempSync(join(tmpdir(), "web-save-audio-"))), () => ({}));
  assert.match(description, /audio \(mp3, wav, ogg, m4a, flac, aac\)/);
});
