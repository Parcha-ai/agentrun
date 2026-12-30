import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { mediaAssets } from "../dist/runner/media-assets.js";
import { localWorkspace } from "../dist/workspace/index.js";
import { AUDIO } from "./fixtures/audio-samples.mjs";
import web, { PNG } from "./fixtures/faux-web-files.mjs";

const mime = "image/png";
const bytes = PNG.length;
const schema = { properties: { image_url: { type: "string" }, prompt: { type: "string" } } };
const photo = { file_id: "photo" };
const publicUrl = "https://cdn.example/files/cat.png";
/** The run's own named end for a file it was given: why, and the declared field it was given in. */
const fault = (why, field) => (error) => {
  assert.deepEqual(error.reason, { kind: "input_file", why, ...(field ? { field } : {}) }, error.message);
  assert.match(error.message, /No job was made and nothing was charged for this call\./);
  if (field) assert.ok(error.message.startsWith(`The input ${field} `), error.message);
  assert.doesNotMatch(error.message, /cdn\.example|photo|guess|callback|YQ==/);
  return true;
};
const receipt = { url: "https://cdn.fal.media/new.png", content_type: mime, size_bytes: bytes };

async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), "media-assets-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const calls = [];
  const reads = [];
  const deps = {
    work: localWorkspace(dir), runId: "example", signal: new AbortController().signal,
    base: "https://gateway.example/api", key: () => "example", guard: web(),
    pins: [],
    checkpoint: async (pins) => { deps.pins = structuredClone(pins); },
    resolve: async (source, limit, signal) => {
      reads.push({ source, limit, signal });
      return { bytes: PNG, mime };
    },
    fetch: async (url, init) => {
      calls.push({ url, init, pins: deps.pins.length });
      return Response.json(receipt);
    },
  };
  return { deps, calls, reads };
}

test("one snapshot and one upload for explicit, inline and nested media, never a URL in state", async (t) => {
  const { deps, calls, reads } = await fixture(t);
  const media = mediaAssets(deps);
  const asset = await media.upload(photo);
  assert.deepEqual(asset, { ref: asset.ref, bytes, mime });
  const input = { image_url: asset, prompt: "keep me", parts: [{ image_urls: [photo, asset] }] };
  const staged = await media.stage(input, {
    properties: {
      ...schema.properties,
      parts: { type: "array", items: { $ref: "#/$defs/Part" } },
    },
    $defs: {
      Part: { properties: { image_urls: { anyOf: [{ type: "array", items: { type: "string" } }, { type: "null" }] } } },
    },
  });
  assert.deepEqual(staged, { image_url: receipt.url, prompt: "keep me", parts: [{ image_urls: [receipt.url, receipt.url] }] });
  assert.equal(input.image_url, asset);
  assert.deepEqual(reads, [{ source: photo, limit: 50 * 1024 * 1024, signal: deps.signal }]);
  assert.equal(calls.length, 1);
  const [{ url, init, pins }] = calls;
  assert.equal(pins, 1);
  assert.equal(url, "https://gateway.example/api/grep/fal/upload");
  assert.equal(init.method, "POST");
  assert.equal(init.redirect, "error");
  assert.equal(init.headers.authorization, "Bearer example");
  assert.deepEqual([...init.body.keys()], ["file"]);
  assert.equal(init.body.get("file").type, mime);
  assert.deepEqual(new Uint8Array(await init.body.get("file").arrayBuffer()), PNG);
  assert.equal(deps.pins[0].sha256, createHash("sha256").update(PNG).digest("hex"));
  assert.doesNotMatch(JSON.stringify(deps.pins), /https:/);
  assert.doesNotMatch(JSON.stringify(asset), /https:|photo|file_id/);
});

test("a reclaimed input rechecks access and content before staging its snapshot", async (t) => {
  const { deps, calls } = await fixture(t);
  const file = await mediaAssets(deps).upload(photo);
  const input = { image_url: file };
  await assert.rejects(mediaAssets({ ...deps, resolve: async () => { throw new Error("gone"); } }).stage(input, schema), (error) => error.reason === undefined);
  await assert.rejects(mediaAssets({ ...deps, resolve: async () => ({ bytes: new Uint8Array(3), mime }) }).stage(input, schema), fault("changed", "image_url"));
  assert.equal(calls.length, 1);
});

test("only an interrupted save with the same intent and content can keep a matching destination", async (t) => {
  const { deps } = await fixture(t);
  let intent;
  const media = mediaAssets({ ...deps, beforeSave: async (value) => { intent = value; } });
  const file = await media.upload(photo);
  const request = { file, path: "recovered.png" };
  const saved = await media.save(request);
  await assert.rejects(mediaAssets(deps).save(request), /already in use/);
  const replay = mediaAssets({ ...deps, recoveringSave: intent });
  assert.deepEqual(await replay.save(request), saved);
  await deps.work.write(saved.path, "changed");
  await assert.rejects(replay.save(request), /changed/);
});

test("only the host resolves owned sources and distinct references with the same bytes share a transfer", async (t) => {
  const { deps, calls, reads } = await fixture(t);
  const sources = [photo, { attachment_id: "a" }, { context_path: "face.png" }, { disk_path: "desk/frame.png" }, { run_id: "earlier", path: "media/scene.png" }];
  const media = mediaAssets(deps);
  for (const source of sources) await media.stage({ image_url: source }, schema);
  assert.deepEqual(reads.map((r) => r.source), sources);
  assert.equal(calls.length, 1);
  await assert.rejects(mediaAssets({ ...deps, resolve: undefined }).upload({ attachment_id: "new" }), /unavailable/);
});

test("a wrong inline file ends by name with its field, before any resolution, transfer or checkpoint", async (t) => {
  const { deps, calls, reads } = await fixture(t);
  const media = mediaAssets(deps);
  for (const image_url of [
    "", " ", 7, {}, { url: publicUrl }, { id: "photo" },
    "file:///x", "data:image/png;base64,abc", "https://user@cdn.example/a", "http://cdn.example/a", "https://cdn.example:8443/a",
    "aGVsbG8=", { bytes: [1] }, { ...photo, attachment_id: "a" }, { file_id: "" },
    { context_path: "/x" }, { disk_path: "../x" }, { run_id: "run", path: "a/../x" },
  ]) await assert.rejects(media.stage({ image_url }, schema), (error) => {
    fault("form", "image_url")(error);
    // It says every form a call takes.
    for (const form of ["file_id", "attachment_id", "context_path", "run_id, path", "public https://"]) assert.ok(error.message.includes(form), form);
    return true;
  });
  await assert.rejects(media.stage({ image_url: { ref: "guess", bytes, mime } }, schema), fault("asset", "image_url"));
  await assert.rejects(media.stage({ image_url: [1, 2] }, schema), fault("undeclared", "image_url"));
  for (const [input, field] of [
    // A field the schema does not declare is never named: its name is the program's own.
    [{ other: photo }], [{ callback: photo }], [{ undeclared_url: publicUrl }], [{ nested: { ref: "guess" } }],
    [{ bytes: [1, 2, 3] }], [{ image_base64: "YQ==" }], [{ audio_url: "YQ==" }], [{ video_urls: [1, 2] }],
    [{ image_url: photo, prompt: photo }, "prompt"], [{ prompt: "data:image/png;base64,a" }, "prompt"], [{ prompt: publicUrl }, "prompt"],
  ]) await assert.rejects(media.stage(input, schema), fault("undeclared", field), JSON.stringify(input));
  const urls = { properties: { image_urls: { type: "array", items: { type: "string" } } } };
  await assert.rejects(media.stage({ image_urls: Array(21).fill(photo) }, urls), fault("too_many"));
  assert.deepEqual([calls, reads, deps.pins], [[], [], []]);
});

test("guarded public downloads pin once across a lost gateway reply and process restart", async (t) => {
  const { deps, calls } = await fixture(t);
  const failed = mediaAssets({ ...deps, fetch: async () => { throw new Error("lost " + publicUrl); } });
  await assert.rejects(failed.upload(publicUrl), { message: "Media upload failed or returned an invalid receipt." });
  assert.equal(deps.pins.length, 1);
  assert.doesNotMatch(JSON.stringify(deps.pins), /cdn\.example/);
  let dialled = false;
  deps.guard.fetchImpl = () => { dialled = true; throw new Error(); };
  const asset = await mediaAssets(deps).upload(publicUrl);
  assert.equal(asset.ref, deps.pins[0].ref);
  assert.equal(dialled, false);
  assert.equal(calls.length, 1);
});

test("a public address that can't be used ends by name, and a connection that failed does not", async (t) => {
  const { deps, calls } = await fixture(t);
  await assert.rejects(mediaAssets(deps).upload("https://cdn.example/r/cat"), fault("unreadable"));
  let dialled = false;
  deps.guard.fetchImpl = async () => { dialled = true; return new Response(PNG); };
  await assert.rejects(mediaAssets(deps).upload("https://127.0.0.1/image.png"), fault("unreadable"));
  const missing = { ...deps, guard: { ...deps.guard, lookup: async () => { throw Object.assign(new Error("getaddrinfo"), { code: "ENOTFOUND" }); } } };
  await assert.rejects(mediaAssets(missing).stage({ image_url: publicUrl }, schema), fault("unreadable", "image_url"));
  assert.equal(dialled, false);
  for (const status of [401, 403, 404, 410]) {
    deps.guard.fetchImpl = async () => new Response("gone", { status });
    await assert.rejects(mediaAssets(deps).upload(publicUrl), fault("unreadable"), String(status));
  }
  deps.guard.fetchImpl = async () => new Response(PNG, { headers: { "content-length": String(50 * 1024 * 1024 + 1) } });
  await assert.rejects(mediaAssets(deps).upload(publicUrl), fault("too_large"));
  deps.guard.fetchImpl = async () => new Response("plain text", { headers: { "content-type": mime } });
  await assert.rejects(mediaAssets(deps).upload(publicUrl), fault("type"));
  // A connection that failed may be this server's: it keeps no kind, so it stays ours to look at.
  deps.guard.fetchImpl = async () => { throw new TypeError("fetch failed"); };
  await assert.rejects(mediaAssets(deps).upload(publicUrl), (error) => error.reason === undefined && /Cannot read this media source/.test(error.message));
  // An address whose host can't answer for now says nothing of the file: no kind, so it never reads as a wrong input.
  for (const status of [408, 425, 429, 500, 503, 504]) {
    deps.guard.fetchImpl = async () => new Response("later", { status });
    await assert.rejects(mediaAssets(deps).upload(publicUrl), (error) => error.reason === undefined && /Cannot read this media source/.test(error.message), String(status));
  }
  assert.deepEqual([calls, deps.pins], [[], []]);
});

test("refuse bad gateway receipts without leaking the reply", async (t) => {
  const { deps } = await fixture(t);
  for (const response of [
    Response.redirect(publicUrl), Response.json({ ...receipt, size_bytes: 0 }),
    Response.json({ ...receipt, content_type: "video/mp4" }), Response.json({ ...receipt, url: publicUrl }),
    Response.json({ ...receipt, url: "https://user@fal.media/image.png" }),
    new Response("x".repeat(16385)), new Response("not JSON"), new Response("oops", { status: 403 }),
  ]) {
    deps.fetch = async () => response;
    await assert.rejects(mediaAssets(deps).upload(photo), { message: "Media upload failed or returned an invalid receipt." });
  }
});

test("collect saved outputs, filter links and restage from the run after expiry", async (t) => {
  const { deps, calls, reads } = await fixture(t);
  const path = "media/fal-job-1.png";
  await deps.work.write(path, PNG);
  const url = "https://fal.media/expired.png";
  const answer = {
    ok: true, files: [{ path, bytes, content_type: mime, url }],
    result: { seed: 12, images: [{ url, width: 3 }], lines: ["ok", "go to " + url, deps.key()], [url]: "expired", file_id: "other" },
  };
  const result = await mediaAssets(deps).collect(answer);
  assert.deepEqual(result.data, { seed: 12, images: [{ width: 3 }], lines: ["ok", null, null] });
  assert.doesNotMatch(JSON.stringify([result, deps.pins]), /expired|fal\.media/);
  const resumed = mediaAssets(deps);
  assert.deepEqual(await resumed.collect(answer), result);
  const [file] = result.files;
  assert.deepEqual(await resumed.stage({ image_url: file }, schema), { image_url: receipt.url });
  assert.deepEqual(reads, []);
  assert.equal(calls.length, 1);
  assert.deepEqual(await resumed.save({ file, path: "clip.png" }), { run_id: "example", path: "media/clip.png", bytes, mime });
  assert.deepEqual(new Uint8Array(await deps.work.read("media/clip.png")), PNG);
  for (const name of ["clip.png", "clip.jpg", "../clip.png", "media/../clip.png", "/clip.png", "other/clip.png", "media/fal-future.png"]) {
    await assert.rejects(resumed.save({ file, path: name }));
  }
  await assert.rejects(resumed.save({ file: { ...file, bytes: 99 }, path: "new.png" }), /modified/);
  await deps.work.write(path, PNG.slice().fill(0, 16));
  await assert.rejects(mediaAssets(deps).stage({ image_url: file }, schema), /changed/);
  await assert.rejects(resumed.save({ file, path: "altered.png" }), /changed/);
  assert.equal(calls.length, 1);
});

test("copy failures stay visible, oversized data is suppressed, cancelled claims do no work", async (t) => {
  const { deps, reads, calls } = await fixture(t);
  const media = mediaAssets(deps);
  await assert.rejects(media.collect({ ok: true, files: [], unsaved: [{ url: publicUrl }] }), /could not be saved/);
  await assert.rejects(media.collect({ ok: true, files: [{ path: "media/large.png", bytes: 200 * 1024 * 1024 + 1 }] }), /size/);
  assert.deepEqual(await media.collect({ ok: true, files: [], result: "x".repeat(150_000) }), { files: [], data: null });
  const stopped = mediaAssets({ ...deps, signal: AbortSignal.abort() });
  await assert.rejects(stopped.upload(photo), { name: "AbortError" });
  await assert.rejects(stopped.stage({}, {}), { name: "AbortError" });
  assert.deepEqual([reads, calls], [[], []]);
});

test("a direct provider key never goes to an upload and a failed checkpoint stops transfer", async (t) => {
  const { deps, calls } = await fixture(t);
  await assert.rejects(mediaAssets({ ...deps, route: "direct" }).upload(photo), /gateway/);
  const checkpoint = async () => { throw new Error("claim lost"); };
  await assert.rejects(mediaAssets({ ...deps, pins: [], checkpoint }).upload(photo), /claim lost/);
  assert.deepEqual(calls, []);
});

test("declared audio in an MP4 container keeps its audio type", async (t) => {
  const { deps } = await fixture(t);
  const clip = Buffer.from("\0\0\0\x18ftypM4A ");
  deps.resolve = async () => ({ bytes: clip, mime: "audio/mp4" });
  deps.fetch = async () => Response.json({ ...receipt, content_type: "audio/mp4", size_bytes: clip.length });
  const media = mediaAssets(deps);
  const file = await media.upload({ attachment_id: "recording" });
  assert.equal(file.mime, "audio/mp4");
  assert.equal((await media.save({ file, path: "clip.m4a" })).path, "media/clip.m4a");
});

for (const [what, clip, declared, extension] of [["FLAC", AUDIO.flac, "audio/flac", "flac"], ["AAC in ADTS frames", AUDIO.aac, "audio/aac", "aac"], ["Opus in Ogg", AUDIO.opus, "audio/ogg", "ogg"]]) {
  test(`declared ${what} keeps its audio type, uploaded and saved under its own extension`, async (t) => {
    const { deps, calls } = await fixture(t);
    deps.resolve = async () => ({ bytes: clip, mime: declared });
    deps.fetch = async (url, init) => (calls.push({ url, init }), Response.json({ ...receipt, content_type: declared, size_bytes: clip.length }));
    const media = mediaAssets(deps);
    const file = await media.upload({ attachment_id: "recording" });
    assert.equal(file.mime, declared);
    assert.equal(calls[0].init.body.get("file").name, `file.${extension}`);
    assert.equal((await media.save({ file, path: `clip.${extension}` })).path, `media/clip.${extension}`);
  });
}

test("a media program can collect and save a model download only under its own extension", async (t) => {
  const { deps, calls } = await fixture(t);
  const media = mediaAssets(deps);
  const path = "media/fal-job-1.obj";
  const body = Buffer.from("v 0 0 0\n");
  const mime = "application/octet-stream";
  await deps.work.write(path, body);
  const answer = { ok: true, files: [{ path, bytes: body.length, content_type: mime }], result: {} };
  const { files: [file] } = await media.collect(answer);
  assert.equal(file.mime, mime);
  assert.deepEqual(await media.save({ file, path: "mesh.obj" }), { run_id: "example", path: "media/mesh.obj", bytes: body.length, mime });
  assert.deepEqual(Buffer.from(await deps.work.read("media/mesh.obj")), body);
  await assert.rejects(media.save({ file, path: "mesh.mtl" }));
  await assert.rejects(media.stage({ image_url: file }, schema), fault("type", "image_url"));
  assert.deepEqual(calls, []);
});
