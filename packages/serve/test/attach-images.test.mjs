// Each image a model request carries is checked where it is attached (attach-images.ts): one a provider would refuse
// goes as a short text saying why, so one bad screenshot no longer fails the whole run with "Invalid image data URL".
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { test } from "node:test";
import { crc32 } from "node:zlib";
import { createModels } from "@earendil-works/pi-ai/models";
import { attachableImages, notAttached, unattachable } from "../dist/attach-images.js";
import { redactedAnswer } from "../dist/key-refusal.js";
import { sessionProvider } from "../dist/port-models.js";
import { heldRedactor, secretRedactor } from "../dist/runner/redact.js";
import { answersCutInside, cutAnswer } from "../dist/tools.js";
import { stranger } from "./fixtures/stranger.mjs";

// A real 640x400 PNG and a real 640x313 JPEG headless Chrome captured of a page, each's base64 past the 8,192 characters
// the run's cut reads as one piece.
const pngBytes = readFileSync(new URL("./fixtures/screenshot.png", import.meta.url));
const png = pngBytes.toString("base64");
const jpeg = readFileSync(new URL("./fixtures/screenshot.jpg", import.meta.url)).toString("base64");

test("the run's cut on a tool's answer keeps an image block's data whole only when it is an image, and cuts every other data as text", () => {
  assert.ok(png.length > 8_192 && jpeg.length > 8_192);
  const held = `sk-${"k3Yq9".repeat(1_800)}`;
  const cut = (text) => redactedAnswer(text, [held]);
  const answer = (block) => cutAnswer({ content: [{ type: "text", text: "url: https://example.test/" }, block] }, cut).content[1];
  // A real screenshot passes whole, as a PNG and as a JPEG.
  assert.equal(answer({ type: "image", data: png, mimeType: "image/png" }).data, png);
  assert.equal(answer({ type: "image", data: jpeg, mimeType: "image/jpeg" }).data, jpeg);
  // A held key's base64 dressed as an image block, a JPEG's bytes named a PNG, and a PNG with a held key written after
  // its header are each cut.
  assert.equal(answer({ type: "image", data: Buffer.from(held).toString("base64"), mimeType: "image/png" }).data, "[redacted]");
  assert.equal(answer({ type: "image", data: jpeg, mimeType: "image/png" }).data, "[redacted]");
  assert.equal(answer({ type: "image", data: Buffer.concat([pngBytes, Buffer.from(held)]).toString("base64"), mimeType: "image/png" }).data, "[redacted]");
  // The key as text, on a block of another type, is cut as before.
  assert.equal(answer({ type: "resource", data: held }).data, "[redacted]");
});

// A private ancillary PNG chunk just before IEND, with a valid length and CRC even when its padding holds text.
function paddedImage(value = "", inside = false) {
  const padding = Buffer.alloc(20_000);
  if (inside) padding.write(value, 10_000);
  const body = Buffer.concat([Buffer.from("paDd"), padding, Buffer.from(inside ? "" : ` ${value} `)]);
  const chunk = Buffer.alloc(body.length + 8);
  chunk.writeUInt32BE(body.length - 4);
  body.copy(chunk, 4);
  chunk.writeUInt32BE(crc32(body), body.length + 4);
  const data = Buffer.concat([pngBytes.subarray(0, -12), chunk, pngBytes.subarray(-12)]).toString("base64");
  const block = { type: "image", mimeType: "image/png", data };
  assert.equal(unattachable(block), undefined);
  return block;
}

const value = "example-held-789xyz";
const known = secretRedactor([value]);
const clean = paddedImage();

test("a clean PNG with 20,000 zero bytes reaches the model whole through cutAnswer", () => {
  assert.ok(cutAnswer({ content: [clean] }, known).content[0].data === clean.data);
});

test("answersCutInside keeps a clean padded PNG and checks values acquired during execution", async () => {
  const cut = heldRedactor(secretRedactor(["another-held-value"]));
  const tool = answersCutInside({ name: "screenshot", async execute() {
    cut.hold([value]);
    return { content: [clean, paddedImage(value)] };
  } }, cut);
  const { content } = await tool.execute("call", {}, new AbortController().signal);
  assert.ok(content[0].data === clean.data);
  assert.equal(content[1].data, "[redacted]");
});

const shape = `sk-${"aB3cD".repeat(9)}`;
for (const [form, text, inside] of [
  ["literal", value, false],
  ["base64", Buffer.from(value).toString("base64"), false],
  ["hex", Buffer.from(value).toString("hex"), false],
  ["percent-encoded", [...Buffer.from(value)].map((byte) => `%${byte.toString(16)}`).join(""), false],
  ["literal inside the padding", value, true],
  ["secret shape", shape, false],
  ["secret shape inside the padding", shape, true],
]) {
  test(`the picture is withheld for a ${form} match`, () => {
    assert.ok(cutAnswer(paddedImage(text, inside), known).data === "[redacted]");
  });
}

test("a cut without heldValues still checks decoded bytes with its text cut", () => {
  const cut = (text) => known(text);
  assert.equal(cutAnswer({ type: "image", mimeType: "image/png", data: png }, cut).data, png);
  assert.equal(cutAnswer(clean, cut).data, "[redacted]");
  assert.equal(cutAnswer(paddedImage(value), cut).data, "[redacted]");
});

test("text beside the picture and non-image data still pass through the text cut", () => {
  const text = `before ${value} ${"x".repeat(20_000)} after`;
  const { content } = cutAnswer({ content: [clean, { type: "text", text }, { type: "resource", data: clean.data }] }, known);
  assert.equal(content[1].text, "before [redacted] [redacted] after");
  assert.equal(content[2].data, "[redacted]");
});

test("an image is attachable only with a known type, data that is base64, bytes of the type it names, and a header that says its size", () => {
  assert.equal(unattachable({ data: png, mimeType: "image/png" }), undefined);
  assert.equal(unattachable({ data: "[redacted]", mimeType: "image/png" }), "its data is not base64");
  assert.equal(unattachable({ data: "", mimeType: "image/png" }), "it is empty");
  assert.equal(unattachable({ data: png, mimeType: "image/bmp" }), 'its type "image/bmp" is not PNG, JPEG, GIF or WebP');
  // A name every object inherits is no type either.
  for (const name of ["__proto__", "toString", "constructor"]) assert.equal(unattachable({ data: png, mimeType: name }), `its type "${name}" is not PNG, JPEG, GIF or WebP`);
  assert.equal(unattachable({ data: png, mimeType: "image/jpeg" }), "its bytes are not a image/jpeg");
  // The PNG's eight-byte signature and nothing after it: no IHDR to say its size.
  assert.equal(unattachable({ data: png.slice(0, 12), mimeType: "image/png" }), "its image/png header does not say its size");
});

test("attachableImages puts a text saying why in place of each image that cannot be attached, and keeps the context as it is when every image can be", () => {
  const good = { role: "user", content: [{ type: "text", text: "look" }, { type: "image", data: png, mimeType: "image/png" }], timestamp: 0 };
  const context = { systemPrompt: "s", messages: [good] };
  assert.equal(attachableImages(context), context);
  const bad = { role: "toolResult", toolCallId: "c1", toolName: "screenshot", content: [{ type: "image", data: "[redacted]", mimeType: "image/png" }], isError: false, timestamp: 0 };
  const out = attachableImages({ ...context, messages: [good, bad] });
  assert.equal(out.messages[0], good);
  assert.deepEqual(out.messages[1].content, [{ type: "text", text: notAttached("its data is not base64") }]);
  assert.equal(out.messages[1].toolCallId, "c1");
});

test("through the session's provider, the request a model is sent holds the good image's data URL and the bad one's note, never a data URL of non-base64", { timeout: 30_000 }, async (t) => {
  const bodies = [];
  const strays = [];
  const server = createServer((req, res) => {
    if (stranger(req, res, { own: (path, method) => method === "POST" && path === "/v1/responses", strays })) return;
    let raw = "";
    req.on("data", (chunk) => (raw += chunk));
    req.on("end", () => {
      bodies.push(JSON.parse(raw));
      res.writeHead(400, { "content-type": "application/json" }).end(JSON.stringify({ error: { message: "the test reads the request only", type: "invalid_request_error" } }));
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const url = `http://127.0.0.1:${server.address().port}`;
  const probe = await fetch(url, { signal: t.signal });
  await probe.text();
  assert.equal(probe.status, 404);
  assert.ok(strays.some(({ method, path }) => method === "GET" && path === "/"));
  const models = createModels();
  models.setProvider(sessionProvider("openai-responses", { url, key: "session-key" }, "gpt-test", { provider: "session", keyName: "AGENTRUN_SESSION_KEY", reasoning: false }));
  const model = models.getModel("session", "gpt-test");
  await models.completeSimple(model, { messages: [{ role: "user", timestamp: 0, content: [
    { type: "text", text: "two screenshots" },
    { type: "image", data: png, mimeType: "image/png" },
    { type: "image", data: "[redacted]", mimeType: "image/png" },
  ] }] });
  assert.equal(bodies.length, 1);
  const parts = bodies[0].input.flatMap((item) => (Array.isArray(item.content) ? item.content : []));
  const images = parts.filter((part) => part.type === "input_image").map((part) => part.image_url);
  assert.deepEqual(images, [`data:image/png;base64,${png}`]);
  assert.ok(parts.some((part) => part.type === "input_text" && part.text === notAttached("its data is not base64")), JSON.stringify(parts).slice(0, 400));
});
