// A fal job's outputs are saved by what their bytes are (fal-gateway.ts collection, web-save.ts bySignature): fal names
// each output's type and its file host sends a Content-Type, and either may disagree with the bytes (a PNG fal calls
// image/jpeg). Bytes whose signature is one of the types the collection saves are saved under that type's extension, the
// declared and served types told on the log, never trusted either way; bytes of no such signature are refused as before.
// web_save, where a person names the path, keeps every check: a path or Content-Type the bytes disagree with is refused.
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { falJob } from "../dist/fal-gateway.js";
import { webSave } from "../dist/web-save.js";
import { localWorkspace } from "../dist/workspace/index.js";
import { PNG } from "./fixtures/faux-web-files.mjs";

const MODEL = "fal-ai/flux-pro";
const REQUEST = "0b7a8f2e-1c3d-4e5f-8a9b-0c1d2e3f4a5b";
const HTML = new TextEncoder().encode("<!doctype html><title>not an image</title>");

/** A file host serving `bytes` as `type` at any path of cdn.example, counting its downloads. */
function host(bytes, type) {
  const got = [];
  return {
    got,
    guard: {
      lookup: async (name) => {
        if (name === "cdn.example") return ["93.184.216.40"];
        throw Object.assign(new Error(`getaddrinfo ENOTFOUND ${name}`), { code: "ENOTFOUND" });
      },
      fetchImpl: async (url) => (got.push(url.href), new Response(bytes, { status: 200, headers: { "content-type": type } })),
    },
  };
}

/** Collect the finished job once, fal declaring its one output `declared` at a URL ending `.suffix`. */
async function collect({ declared, suffix, served, bytes = PNG, root = mkdtempSync(join(tmpdir(), "fal-output-signature-")) }) {
  const cdn = host(bytes, served);
  const lines = [];
  const answer = await falJob({ model: MODEL, request_id: REQUEST }, {
    route: "gateway", base: "https://gateway.example", key: () => "run-key", models: [MODEL], deadlineMs: 0,
    work: localWorkspace(root), guard: cdn.guard, log: (line) => lines.push(line),
    fetch: async (url, init) => {
      assert.equal(init.method, "GET");
      if (url.endsWith(`/requests/${REQUEST}/status`)) return Response.json({ status: "COMPLETED" });
      assert.ok(url.endsWith(`/requests/${REQUEST}`), url);
      return Response.json({ images: [{ url: `https://cdn.example/files/output.${suffix}`, content_type: declared }] });
    },
  });
  const media = join(root, "media");
  return { answer, lines, root, downloads: cdn.got.length, files: (() => { try { return readdirSync(media); } catch { return []; } })() };
}

for (const [n, declared, suffix, served] of [
  [1, "image/jpeg", "png", "image/png"],
  [2, "image/jpeg", "png", "image/jpeg"],
  [3, "image/png", "jpg", "image/jpeg"],
]) {
  test(`case ${n}: PNG bytes fal declares ${declared} at a .${suffix} URL, served as ${served}, save as a .png and say what was overruled`, async () => {
    const { answer, lines, root, files } = await collect({ declared, suffix, served });
    assert.equal(answer.ok, true);
    assert.equal(answer.unsaved, undefined, JSON.stringify(answer.unsaved));
    assert.deepEqual(answer.files.map(({ path, content_type, bytes }) => [path, content_type, bytes]), [[`media/fal-${REQUEST}-1.png`, "image/png", PNG.length]]);
    assert.deepEqual(files, [`fal-${REQUEST}-1.png`]);
    assert.deepEqual(new Uint8Array(readFileSync(join(root, "media", files[0]))), PNG);
    assert.equal(lines.length, 1, JSON.stringify(lines));
    assert.match(lines[0], new RegExp(`fal output 1 of request ${REQUEST} saved as image/png by its bytes: fal declared ${declared}`));
    assert.doesNotMatch(lines[0], /https?:/, "no URL on the log");
  });
}

for (const [n, suffix] of [[4, "jpg"], [5, "png"]]) {
  test(`case ${n}: PNG bytes declared and served as image/png at a .${suffix} URL save as a .png, as before, with nothing overruled`, async () => {
    const { answer, lines, files } = await collect({ declared: "image/png", suffix, served: "image/png" });
    assert.deepEqual(answer.files.map(({ path }) => path), [`media/fal-${REQUEST}-1.png`]);
    assert.equal(answer.unsaved, undefined);
    assert.deepEqual(files, [`fal-${REQUEST}-1.png`]);
    assert.deepEqual(lines, []);
  });
}

test("bytes of no saved media type are refused as before, whatever fal and the host call them, and nothing is written", async () => {
  const { answer, lines, files } = await collect({ declared: "image/png", suffix: "png", served: "image/png", bytes: HTML });
  assert.deepEqual(answer.files, []);
  assert.equal(answer.unsaved.length, 1);
  assert.match(answer.unsaved[0].refused, /the host says image\/png, but the bytes are not image\/png/);
  assert.deepEqual(files, []);
  assert.deepEqual(lines, []);
});

test("a later collection of the same job keeps the file saved under its bytes' type, downloading nothing again", async () => {
  const first = await collect({ declared: "image/jpeg", suffix: "png", served: "image/png" });
  const again = await collect({ declared: "image/jpeg", suffix: "png", served: "image/png", root: first.root });
  assert.equal(again.downloads, 0);
  assert.deepEqual(again.answer.files.map(({ path, kept }) => [path, kept]), [[`media/fal-${REQUEST}-1.png`, true]]);
  assert.deepEqual(again.files, [`fal-${REQUEST}-1.png`]);
});

test("web_save keeps every check: a path or Content-Type the bytes disagree with is refused, the file unsaved", async () => {
  for (const [path, served, words] of [
    ["media/output.jpg", "image/png", /the path's extension \.jpg is image\/jpeg, but the bytes are image\/png/],
    ["media/output.png", "image/jpeg", /the host says image\/jpeg, but the bytes are image\/png/],
  ]) {
    const root = mkdtempSync(join(tmpdir(), "fal-output-signature-"));
    const saved = await webSave({ url: "https://cdn.example/files/output.png", path }, localWorkspace(root), host(PNG, served).guard);
    assert.equal(saved.ok, false);
    assert.match(saved.refused, words);
    assert.equal(saved.overruled, undefined);
    assert.throws(() => readdirSync(join(root, "media")));
  }
});

test("bytes several types share keep the type fal or the host said, when the bytes may be it: an ISO audio file stays .m4a", async () => {
  // An ISO media file's ftyp box with a generic brand: video/mp4 or audio/mp4 by its bytes alone.
  const ISO = Uint8Array.from([0, 0, 0, 0x18, ...new TextEncoder().encode("ftypisom"), 0, 0, 2, 0, ...new TextEncoder().encode("isomiso2mp41"), ...Array(64).fill(0)]);
  for (const [declared, suffix, served, path, type] of [
    ["audio/mp4", "m4a", "audio/mp4", "m4a", "audio/mp4"],
    ["audio/mp4", "m4a", "video/mp4", "m4a", "audio/mp4"],
    ["video/mp4", "mp4", "video/mp4", "mp4", "video/mp4"],
  ]) {
    const { answer, lines, files } = await collect({ declared, suffix, served, bytes: ISO });
    assert.deepEqual(answer.files.map(({ path, content_type }) => [path, content_type]), [[`media/fal-${REQUEST}-1.${path}`, type]], declared);
    assert.deepEqual(files, [`fal-${REQUEST}-1.${path}`]);
    assert.deepEqual(lines, [], "nothing overruled: the bytes may be what was said");
  }
});

const isoOf = (brand) => Uint8Array.from([0, 0, 0, 0x18, ...new TextEncoder().encode(`ftyp${brand}`), 0, 0, 2, 0, ...new TextEncoder().encode("isomiso2mp41"), ...Array(64).fill(0)]);

test("bytes several types share, when the path's type is none of them, keep the host's: an ISO file the host calls audio/mp4 is .m4a", async () => {
  // fal names a PNG (so the path says .png), the host serves audio/mp4, the bytes are ISO media: the host's type wins.
  const { answer, lines, files } = await collect({ declared: "image/png", suffix: "png", served: "audio/mp4", bytes: isoOf("isom") });
  assert.deepEqual(answer.files.map(({ path, content_type }) => [path, content_type]), [[`media/fal-${REQUEST}-1.m4a`, "audio/mp4"]]);
  assert.deepEqual(files, [`fal-${REQUEST}-1.m4a`]);
  assert.match(lines[0], /saved as audio\/mp4 by its bytes: fal declared image\/png, the path said image\/png, its host said audio\/mp4/);
});

test("HEIF, AVIF, QuickTime and 3GPP files are refused on collection, never saved as an .mp4, whatever fal and the host declare", async () => {
  for (const brand of ["heic", "mif1", "avif", "qt  ", "3gp4", "3g2a", "3ge6", "3gg6", "3gs7", "3gr6"]) {
    for (const [declared, suffix, served] of [["video/mp4", "mp4", "video/mp4"], ["image/png", "png", "image/png"], ["audio/mp4", "m4a", "audio/mp4"]]) {
      const { answer, files } = await collect({ declared, suffix, served, bytes: isoOf(brand) });
      assert.deepEqual(answer.files, [], `${brand} as ${declared}`);
      assert.match(answer.unsaved[0].refused, /HEIF, AVIF, QuickTime or 3GPP/, `${brand} as ${declared}`);
      assert.deepEqual(files, []);
    }
  }
});

test("the web_save tool never takes the collection's signature rule: bytes its path or host disagree with are refused", async () => {
  const { webSaveTool } = await import("../dist/web-save.js");
  const root = mkdtempSync(join(tmpdir(), "fal-output-signature-"));
  const tool = webSaveTool(() => localWorkspace(root), () => host(PNG, "image/png").guard);
  const answer = (await tool.execute({ url: "https://cdn.example/files/output.png", path: "media/output.jpg" }, undefined, undefined)).details;
  assert.equal(answer.ok, false);
  assert.match(answer.refused, /the path's extension \.jpg is image\/jpeg, but the bytes are image\/png/);
  assert.throws(() => readdirSync(join(root, "media")));
});

test("an unsaved output's journaled reason carries no URL, and a refusal says refused once", async () => {
  const { unsavedReasons } = await import("../dist/runner/media-effects.js");
  assert.deepEqual(unsavedReasons([
    { url: "https://cdn.example/a.png", error: "not saved: fetch failed for https://cdn.example/files/a.png?n=1 then http://other.example/x" },
    { url: "https://cdn.example/b.png", refused: "refused: the host says image/png, but the bytes are not image/png" },
    { url: "https://cdn.example/c.bin", refused: "not saved: fal says it is a .bin file" },
  ]), [
    "error: not saved: fetch failed for <url> then <url>",
    "refused: the host says image/png, but the bytes are not image/png",
    "refused: not saved: fal says it is a .bin file",
  ]);
});
