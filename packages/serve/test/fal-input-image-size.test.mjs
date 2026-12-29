// fal models billed per megapixel of an output whose size follows the input image: the image's width and height are
// read from its header (a PNG's IHDR, a JPEG's frame header, a WebP's VP8, VP8L or VP8X chunk) before the call, as a
// talking head's voice is read for its length, on fal's own media or, on the MCP route, copied there first. The output
// is held at that size times any upscale factor the job names, each side rounded up to a multiple of 64, in whole
// megapixels, and booked at the sizes its output states, up to that hold. Tiny fixture images are built here; no live
// fal call, get_pricing faked, fal's OpenAPI read from its recorded documents (fixtures/fal-openapi.json).
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { after, test } from "node:test";

const load = () => import("../dist/fal-price.js");
const sizes = () => import("../dist/image-size.js");
const text = (body) => ({ content: [{ type: "text", text: JSON.stringify(body) }] });
const signal = new AbortController().signal;
const pricing = (unitPrice, unit) => async (tool, args) => {
  assert.equal(tool, "get_pricing");
  return { structuredContent: { prices: [{ endpoint_id: args.endpoint_id, unit, unit_price: unitPrice, currency: "USD" }] } };
};
const usd = (n) => Math.round(n * 1e6) / 1e6;

/** No test here reaches a host off this machine: for the whole file the global fetch refuses every host but loopback,
 *  recording it for the last test. node --test runs each test file in a process of its own, so the swap is this file's
 *  alone; it is put back once the file is done. */
const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"]);
const leftTheMachine = [];
const globalFetch = globalThis.fetch;
globalThis.fetch = async (input, init) => {
  const url = new URL(input instanceof Request ? input.url : String(input));
  if (!LOOPBACK.has(url.hostname)) {
    leftTheMachine.push(url.href);
    throw new TypeError(`a fetch to ${url.host} was refused: no test here leaves this machine`);
  }
  return globalFetch(input, init);
};
after(() => {
  globalThis.fetch = globalFetch;
});

/** fal's OpenAPI documents as recorded, trimmed to their submit request's input (fixtures/fal-openapi.json). */
const RECORDED = JSON.parse(readFileSync(new URL("./fixtures/fal-openapi.json", import.meta.url), "utf8"));
/** Length rules that read fal's OpenAPI from RECORDED: an endpoint with none recorded can't be read. */
async function recordedLengths() {
  const { falLengthRules } = await import("../dist/fal-length-rule.js");
  return falLengthRules({
    read: async (endpoint) => {
      if (!Object.hasOwn(RECORDED, endpoint)) throw new Error("fal's OpenAPI answered 404");
      return structuredClone(RECORDED[endpoint]);
    },
  });
}
const MP = { unit: "megapixels" };
const PMP = { unit: "processed megapixels" };

/** A PNG's signature and IHDR chunk, stating `width` x `height` (no image data: only the header is read). */
function png(width, height) {
  const b = Buffer.alloc(33);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(b, 0);
  b.writeUInt32BE(13, 8);
  b.write("IHDR", 12, "latin1");
  b.writeUInt32BE(width, 16);
  b.writeUInt32BE(height, 20);
  b.writeUInt8(8, 24);
  b.writeUInt8(2, 25);
  return new Uint8Array(b);
}
/** A JPEG: SOI, an APP1 segment holding a thumbnail's frame header (64 x 64, which must be skipped), then the image's
 *  SOF0 frame header stating `width` x `height`, then SOS. */
function jpeg(width, height) {
  const sof = (w, h) => Buffer.from([0xff, 0xc0, 0x00, 0x11, 0x08, h >> 8, h & 0xff, w >> 8, w & 0xff, 0x03, 1, 0x22, 0, 2, 0x11, 1, 3, 0x11, 1]);
  const thumb = Buffer.concat([Buffer.from("Exif\0\0", "latin1"), Buffer.from([0xff, 0xd8]), sof(64, 64)]);
  const app1 = Buffer.concat([Buffer.from([0xff, 0xe1, (thumb.length + 2) >> 8, (thumb.length + 2) & 0xff]), thumb]);
  return new Uint8Array(Buffer.concat([Buffer.from([0xff, 0xd8]), app1, sof(width, height), Buffer.from([0xff, 0xda, 0x00, 0x02])]));
}
/** A WebP of each kind stating `width` x `height`: lossy (VP8), lossless (VP8L), extended (VP8X). */
function webp(kind, width, height) {
  const b = Buffer.alloc(30);
  b.write("RIFF", 0, "latin1");
  b.writeUInt32LE(22, 4);
  b.write("WEBP", 8, "latin1");
  b.write(kind, 12, "latin1");
  b.writeUInt32LE(10, 16);
  if (kind === "VP8 ") {
    Buffer.from([0x9d, 0x01, 0x2a]).copy(b, 23);
    b.writeUInt16LE(width, 26);
    b.writeUInt16LE(height, 28);
  } else if (kind === "VP8L") {
    b.writeUInt8(0x2f, 20);
    b.writeUInt32LE(((width - 1) & 0x3fff) | (((height - 1) & 0x3fff) << 14), 21);
  } else {
    b.writeUIntLE(width - 1, 24, 3);
    b.writeUIntLE(height - 1, 27, 3);
  }
  return new Uint8Array(b);
}
const GIF = new Uint8Array(Buffer.from("GIF89a\x10\x00\x10\x00\x00\x00\x00", "latin1"));

const IMAGE = "https://v3.fal.media/files/in.png";
const OTHER = "https://v3.fal.media/files/other.png";
/** A MediaReader serving `files` by URL; anything else throws. Each read is recorded with how it was asked. */
function reader(files) {
  const reads = [];
  const media = async (url, _signal, read) => {
    reads.push({ url, read });
    if (!Object.hasOwn(files, url)) throw new Error(`no file at ${url}`);
    return files[url];
  };
  return Object.assign(media, { reads });
}

test("a PNG's, a JPEG's and each WebP's width and height are read from the header; a thumbnail's frame inside APP1 is skipped", async () => {
  const { imageSize } = await sizes();
  assert.deepEqual(imageSize(png(2000, 1500)), { width: 2000, height: 1500 });
  assert.deepEqual(imageSize(jpeg(3024, 4032)), { width: 3024, height: 4032 });
  assert.deepEqual(imageSize(webp("VP8 ", 1280, 720)), { width: 1280, height: 720 });
  assert.deepEqual(imageSize(webp("VP8L", 640, 480)), { width: 640, height: 480 });
  assert.deepEqual(imageSize(webp("VP8X", 4000, 3000)), { width: 4000, height: 3000 });
  assert.equal(imageSize(GIF), undefined);
  assert.equal(imageSize(jpeg(100, 100).slice(0, 30)), undefined, "a JPEG cut short of its frame header is unread");
});

test("a no-image_size image model (BEN v2) is held at its input image's size in whole megapixels, and booked at its output's", async () => {
  const { falQuote, falMeter } = await load();
  const media = reader({ [IMAGE]: png(2000, 1500) });
  // fal's page: $0.025 per megapixel. 2000 x 1500, each side rounded up to 64 (2048 x 1536), is 3.15 million pixels:
  // 4 megapixels.
  const quote = await falQuote("fal-ai/ben/v2/image", { image_url: IMAGE }, { ...MP, unitPrice: 0.025 }, { media });
  assert.ok("usd" in quote, JSON.stringify(quote));
  assert.equal(quote.usd, 0.1, quote.words);
  assert.match(quote.words, /2000x1500/);
  // Only the header is read: a cut read under a small cap.
  assert.equal(media.reads.length, 1);
  assert.equal(media.reads[0].read.cut, true);
  assert.ok(media.reads[0].read.maxBytes <= 4 * 1024 * 1024);
  const metered = await falMeter({ media: reader({ [IMAGE]: png(2000, 1500) }) }).quote("run_model", { endpoint_id: "fal-ai/ben/v2/image", input: { image_url: IMAGE } }, pricing(0.025, "megapixels"), signal);
  assert.equal(metered.unpriceable, undefined, metered.unpriceable);
  assert.equal(metered.holdUsd, 0.1);
  const done = text({ request_id: "00000000-0000-4000-8000-0000000000d1", status: "completed", result: { image: { url: "https://v3.fal.media/files/out.png", width: 2000, height: 1500 } } });
  assert.equal(metered.chargeOf(done), 0.075, "booked at its output's 3 megapixels");
});

const exact = [
  // An image-to-image model with no size field, at num_images: fal's page $0.025 a megapixel; a JPEG 1024 x 1024 is
  // 1.05 million pixels, 2 megapixels (fal's megapixel is not stated on its page: a million pixels, the larger count).
  ["fal-ai/flux/krea/image-to-image", { image_url: IMAGE, prompt: "a fox", num_images: 3 }, jpeg(1024, 1024), 0.025, usd(0.025 * 2 * 3)],
  // An upscale factor: Clarity's upscale_factor 3 on 1000 x 800 is 3000 x 2400, 3008 x 2432 rounded to 64: 8 megapixels.
  ["fal-ai/clarity-upscaler", { image_url: IMAGE, upscale_factor: 3 }, jpeg(1000, 800), 0.03, usd(0.03 * 8)],
  // Its default factor, 2: 2000 x 1600, 2048 x 1600: 4 megapixels.
  ["fal-ai/clarity-upscaler", { image_url: IMAGE }, webp("VP8 ", 1000, 800), 0.03, usd(0.03 * 4)],
  // SeedVR's target mode: 1080p on a 640 x 480 image scales its short side to 1080 (the largest reading), 1440 x 1080.
  ["fal-ai/seedvr/upscale/image", { image_url: IMAGE, upscale_mode: "target", target_resolution: "1080p" }, webp("VP8L", 640, 480), 0.001, usd(0.001 * 2)],
  // FLUX Kontext's match_input, its default: the input's size, in multiples of 16 (held at 64).
  ["fal-ai/flux-kontext/dev", { image_url: IMAGE, prompt: "make it night" }, png(1500, 1000), 0.025, usd(0.025 * 2)],
  // Outpaint: the canvas grows by the margins it names; 1000 x 1000 + 200 + 200 is 1400 x 1000 (1408 x 1024): 2.
  ["fal-ai/image-apps-v2/outpaint", { image_url: IMAGE, expand_left: 200, expand_right: 200, num_images: 2 }, png(1000, 1000), 0.035, usd(0.035 * 2 * 2)],
];
for (const [endpoint, input, bytes, rate, want] of exact) {
  test(`${endpoint} ${JSON.stringify(input)} is held at $${want} from its input image's size`, async () => {
    const { falQuote } = await load();
    const quote = await falQuote(endpoint, input, { ...MP, unitPrice: rate }, { media: reader({ [IMAGE]: bytes }) });
    assert.ok("usd" in quote, JSON.stringify(quote));
    assert.equal(quote.usd, want, quote.words);
  });
}

test("FLUX.2 edit is billed per processed megapixel: each input image and each output, in fal's megapixel of 1024 x 1024", async () => {
  const { falQuote } = await load();
  // $0.012 a megapixel of input and output (fal's page): square_hd out (1), inputs of 1 and 2 megapixels.
  const media = reader({ [IMAGE]: png(1024, 1024), [OTHER]: png(2048, 1024) });
  const quote = await falQuote("fal-ai/flux-2/edit", { prompt: "a fox", image_urls: [IMAGE, OTHER], image_size: "square_hd" }, { ...PMP, unitPrice: 0.012 }, { media });
  assert.ok("usd" in quote, JSON.stringify(quote));
  assert.equal(quote.usd, usd(0.012 * 4), quote.words);
  // A LoRA gallery model with no image_size makes its output at its input image's size.
  const gallery = await falQuote("fal-ai/flux-2-lora-gallery/add-background", { image_urls: [OTHER] }, { ...PMP, unitPrice: 0.021 }, { media });
  assert.equal(gallery.usd, usd(0.021 * 4), gallery.words);
});

test("an image whose format is not read (a GIF) is refused, never held at a guess", async () => {
  const { falQuote } = await load();
  const quote = await falQuote("fal-ai/ben/v2/image", { image_url: IMAGE }, { ...MP, unitPrice: 0.025 }, { media: reader({ [IMAGE]: GIF }) });
  assert.ok("unpriceable" in quote, JSON.stringify(quote));
  assert.match(quote.unpriceable, /PNG, JPEG or WebP/);
});

for (const [width, height] of [[0, 600], [200_000, 10], [10, 100_001]]) {
  test(`an image stating ${width} x ${height} pixels is refused as absurd`, async () => {
    const { falQuote } = await load();
    const quote = await falQuote("fal-ai/ddcolor", { image_url: IMAGE }, { ...MP, unitPrice: 0.001 }, { media: reader({ [IMAGE]: png(width, height) }) });
    assert.ok("unpriceable" in quote, JSON.stringify(quote));
    assert.match(quote.unpriceable, /100000 pixels/);
  });
}

test("an image off fal's own media is refused where only fal's media is read (a server's own fal key)", async () => {
  const { falQuote } = await load();
  const elsewhere = "https://images.example/in.png";
  const media = reader({ [elsewhere]: png(512, 512) });
  const quote = await falQuote("fal-ai/nafnet/denoise", { image_url: elsewhere }, { ...MP, unitPrice: 0.0225 }, { media });
  assert.ok("unpriceable" in quote, JSON.stringify(quote));
  assert.match(quote.unpriceable, /not an https URL on fal\.media/);
  assert.equal(media.reads.length, 0, "nothing is read");
});

test("on the MCP route, an image on another host is read whole, measured, copied to fal's storage, and the job leaves naming the copy", async () => {
  const { falMeter } = await load();
  const elsewhere = "https://images.example/in.png";
  const second = "https://images.example/garment.jpg";
  const files = { [elsewhere]: png(1024, 1024), [second]: jpeg(800, 600) };
  const uploads = [];
  const ask = async (tool, args) => {
    if (tool === "get_pricing") return pricing(0.021, "processed megapixels")(tool, args);
    assert.equal(tool, "upload_file");
    uploads.push(args.file_name);
    return text({ url: `https://v3.fal.media/files/up/${args.file_name}` });
  };
  const media = reader(files);
  const input = { image_urls: [elsewhere, second], prompt: "put the garment on" };
  const quote = await falMeter({ media }).quote("run_model", { endpoint_id: "fal-ai/flux-2-lora-gallery/virtual-tryon", input }, ask, signal);
  assert.equal(quote.unpriceable, undefined, quote.unpriceable);
  // The output at its largest input's size (1 megapixel), and its inputs, 1 each.
  assert.equal(quote.holdUsd, usd(0.021 * 3));
  assert.deepEqual(uploads.sort(), ["input.jpg", "input.png"]);
  assert.deepEqual(quote.args?.input.image_urls, ["https://v3.fal.media/files/up/input.png", "https://v3.fal.media/files/up/input.jpg"]);
  assert.ok(media.reads.every((one) => one.read.cut !== true), "a copied file is read whole: its bytes are the ones uploaded");
});

test("an LTX 2.3 endpoint stays refused with a readable image: its output's size is not the image's", async () => {
  const { falQuote } = await load();
  // LTX 2.3 bills width x height x frames of the video it makes; 'auto' derives the video's size from the image's
  // aspect ratio, not its pixels, and the preset sizes' pixels are not stated: the image does not bound the output. Its
  // OpenAPI (recorded 2026-12-16) names the size video_size, not image_size, so it states no image_size default either.
  const lengths = await recordedLengths();
  const quote = await falQuote("fal-ai/ltx-2.3-22b/image-to-video", { image_url: IMAGE, prompt: "a fox" }, { ...MP, unitPrice: 0.001605 }, { media: reader({ [IMAGE]: png(1280, 720) }), lengths });
  assert.ok("unpriceable" in quote, JSON.stringify(quote));
});

test("each input-image model is listed as priced by the most its input lets it cost", async () => {
  const { falPricedBy, BOUNDED_BY } = await load();
  for (const endpoint of ["fal-ai/ben/v2/image", "fal-ai/clarity-upscaler", "fal-ai/flux-2/edit", "fal-ai/image-apps-v2/outpaint", "clarityai/crystal-upscaler"]) {
    assert.deepEqual(falPricedBy(endpoint), { length: BOUNDED_BY }, endpoint);
  }
});

test("no test in this file reached a host off this machine", () => {
  assert.deepEqual(leftTheMachine, []);
});
