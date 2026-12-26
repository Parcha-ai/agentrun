// A media file larger than one message of a run's channel. The run's process holds its files by handle from its runner,
// so each read crosses the channel, whose message holds at most MAX_FRAME (32 MiB), while a media output may be up to
// SAVE_MAX_BYTES and an input up to 50 MiB: such a file is read in pieces. And a finished output that can't be read back
// is collected again from the same job, never made again.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { duplexPair } from "node:stream";
import { after, mock, test } from "node:test";
import { FAL_LENGTH_RULES } from "../dist/fal-length-rule.js";
import { runBigWrites } from "../dist/runner/big-writes.js";
import { mediaAssets } from "../dist/runner/media-assets.js";
import { mediaEffects } from "../dist/runner/media-effects.js";
import { mediaFailureCause, mediaRunError } from "../dist/runner/media-failure.js";
import { Channel, MAX_FRAME } from "../dist/runner/run-channel.js";
import { keepWarmChild, SCRIPT_JAIL_ENV, SCRIPT_JAIL_PATH_ENV } from "../dist/runner/script-jail.js";
import { SAVE_MAX_BYTES } from "../dist/web-save.js";
import { localWorkspace } from "../dist/workspace/index.js";
import { piecedWorkspace } from "../dist/workspace/pieced.js";
import { PNG } from "./fixtures/faux-web-files.mjs";

mock.method(FAL_LENGTH_RULES, "sizeFor", async () => ({ why: "is not read in this test" }));
const MIB = 1024 * 1024;
const mime = "image/png";
const dir = mkdtempSync(join(tmpdir(), "media-large-"));
const launcher = join(dir, "launch");
writeFileSync(launcher, '#!/bin/sh\nwhile [ "$1" != "--" ]; do shift; done\nshift\nexec "$@"\n');
chmodSync(launcher, 0o700);
const saved = [SCRIPT_JAIL_ENV, SCRIPT_JAIL_PATH_ENV].map((key) => [key, process.env[key]]);
process.env[SCRIPT_JAIL_PATH_ENV] ||= launcher;
process.env[SCRIPT_JAIL_ENV] = "required";
after(() => {
  keepWarmChild(false);
  for (const [key, value] of saved) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmSync(dir, { recursive: true, force: true });
});

const sha = (bytes) => createHash("sha256").update(bytes).digest("hex");
/** Made-up bytes of exactly `size` with a PNG's signature, no two 8 MiB pieces of them the same. */
function pngOf(size) {
  const bytes = Buffer.alloc(size);
  for (let at = 0; at < size; at += MIB) bytes.fill((at / MIB) % 251 + 1, at, Math.min(at + MIB, size));
  bytes.set(PNG.subarray(0, 8));
  return bytes;
}

/** A run's files as its own process holds them: its runner's Workspace by handle over a real channel. `reads`, the
 *  length of each read the runner answered; `failing(path)`, asked before each. */
async function heldFiles(t) {
  const files = localWorkspace(mkdtempSync(join(dir, "files-")));
  const reads = [];
  const seen = { failing: () => false };
  const ws = { ...files, stat: (path) => files.stat(path), writeNew: (path, data) => files.writeNew(path, data), write: (path, data) => files.write(path, data),
    read: async (path, range) => {
      if (seen.failing(path)) throw new Error("the disk did not answer");
      const bytes = await files.read(path, range);
      reads.push(bytes.length);
      return bytes;
    } };
  const bigs = runBigWrites();
  const [runnerEnd, childEnd] = duplexPair();
  const runner = new Channel(runnerEnd), child = new Channel(childEnd);
  t.after(() => { bigs.close(); child.close(); runner.close(); });
  runner.expose("held", () => ({ ws, pieces: bigs.pieces(ws) }));
  const held = await child.remote("held").open();
  return { files, reads, seen, work: piecedWorkspace(held.ws, held.pieces) };
}

const model = { id: "demo/edit", name: "Edit" };
const input_schema = { type: "object", properties: { prompt: { type: "string" } } };
const program = `
  const made = await media.run({model: "demo/edit", input: {prompt: "a cat"}})
  return await media.save({file: made.files[0], path: "out.png"})
`;

/** One media run over `held`'s files whose model answers one output of `output` bytes. */
function run(held, output) {
  let now = 100, downloads = 0;
  const history = [], submits = [], settled = [], lines = [];
  const url = "https://cdn.example/files/out.png";
  const host = {
    runId: "example", signal: new AbortController().signal, cancelled: () => false, overrun: async () => false, allow: async () => {},
    persist: async (entry) => { history.push(structuredClone(entry)); },
    paid: { admit: async () => ({}), settle: async (_id, usd) => { settled.push(usd); } },
    gateway: {
      work: held.work, route: "gateway", base: "https://gateway.example", key: () => "run-key", log: (line) => lines.push(line),
      now: () => now, models: [model.id], prices: { prices: new Map([[model.id, 0.25]]) },
      guard: { lookup: async () => ["93.184.216.40"], fetchImpl: async () => { downloads += 1; return output(); } },
      fetch: async (asked, init) => {
        const { pathname } = new URL(asked);
        if (pathname === "/fal-models") return Response.json({ models: [{ ...model, input_schema }] });
        if (pathname === "/fal-submit/demo/edit") {
          submits.push(JSON.parse(init.body));
          return Response.json({ request_id: "request-1" }, { headers: { "x-litellm-response-cost": "0.125" } });
        }
        if (pathname.endsWith("/status")) return Response.json({ status: "COMPLETED" });
        return Response.json({ images: [{ url, content_type: mime }] });
      },
    },
  };
  const claim = (at = now) => {
    now = at;
    return mediaEffects({ code: program, language: "javascript" }, host, JSON.parse(JSON.stringify(history)));
  };
  return { claim, history, submits, settled, lines, downloads: () => downloads };
}
const answering = (bytes) => () => new Response(bytes, { headers: { "content-type": mime, "content-length": String(bytes.length) } });
const failures = (f) => f.history.filter((entry) => entry.type === "job" && entry.job.unsaved).map((entry) => entry.job.saveFailures);

for (const [what, size] of [["just under one message", MAX_FRAME - MIB], ["one message's size", MAX_FRAME], ["one byte over it", MAX_FRAME + 1], ["36 MiB", 36 * MIB], ["one byte over 50 MiB", 50 * MIB + 1]]) {
  test(`an output of ${what} is collected and saved whole, made and booked once`, { timeout: 60_000 }, async (t) => {
    const held = await heldFiles(t);
    const bytes = pngOf(size);
    const f = run(held, answering(bytes));
    const parked = await f.claim();
    assert.equal(parked.state, "parked");
    assert.deepEqual(await f.claim(parked.wakeAt), { state: "ended", output: { run_id: "example", path: "media/out.png", mime, bytes: size } });
    assert.equal(sha(await held.files.read("media/out.png")), sha(bytes));
    assert.ok(Math.max(...held.reads) <= 8 * MIB, `no read past one piece: ${Math.max(...held.reads)}`);
    assert.deepEqual([f.submits.length, f.settled, f.downloads()], [1, [0.125], 1]);
  });
}

test("an input of 40 MiB is read back in pieces and sent whole", { timeout: 60_000 }, async (t) => {
  const held = await heldFiles(t);
  const bytes = pngOf(40 * MIB);
  let sent;
  const media = mediaAssets({
    work: held.work, runId: "example", signal: new AbortController().signal, base: "https://gateway.example", key: () => "run-key", route: "gateway",
    pins: [], checkpoint: async () => {}, resolve: async () => ({ bytes, mime }),
    fetch: async (_url, init) => {
      sent = sha(new Uint8Array(await init.body.get("file").arrayBuffer()));
      return Response.json({ url: "https://cdn.fal.media/in.png", content_type: mime, size_bytes: bytes.length });
    },
  });
  assert.equal((await media.upload({ file_id: "photo" })).bytes, bytes.length);
  assert.equal(sent, sha(bytes));
});

test("a file that ends before its size is refused as changed, never padded", async (t) => {
  const held = await heldFiles(t);
  const bytes = pngOf(20 * MIB);
  await held.files.write("media/fal-x.png", bytes);
  const work = { ...held.work, read: async (path, range) => (await held.files.read(path, range)).subarray(0, range.offset ? 10 : undefined) };
  const media = mediaAssets({ work, runId: "example", signal: new AbortController().signal, pins: [], checkpoint: async () => assert.fail("pinned") });
  await assert.rejects(media.collect({ ok: true, files: [{ path: "media/fal-x.png", bytes: bytes.length, content_type: mime }], result: {} }), /changed/);
});

test("a read-back that fails once after the paid call is made again on the saved file: one job, one booking, one download", async (t) => {
  const held = await heldFiles(t);
  const f = run(held, answering(PNG));
  let fails = 1;
  held.seen.failing = (path) => path.startsWith("media/fal-") && fails-- > 0;
  const submitted = await f.claim();
  const again = await f.claim(submitted.wakeAt);
  assert.equal(again.state, "parked", "its output waits, the run goes on");
  assert.deepEqual(failures(f), [1]);
  assert.match(f.lines[0], /job 1 collected again later \(1 of 3\): unsaved=\["error: not read back: the disk did not answer"\]/);
  const [path] = (await held.files.list("media")).map((entry) => entry.path ?? entry.name);
  assert.match(path, /fal-request-1/, "the finished file is kept");
  assert.deepEqual(await f.claim(again.wakeAt), { state: "ended", output: { run_id: "example", path: "media/out.png", mime, bytes: PNG.length } });
  assert.deepEqual([f.submits.length, f.settled, f.downloads()], [1, [0.125], 1]);
});

test("a read-back that keeps failing ends the run by name, says where the file is, and never makes the job again", async (t) => {
  const held = await heldFiles(t);
  const f = run(held, answering(PNG));
  held.seen.failing = (path) => path.startsWith("media/fal-");
  let end = await f.claim();
  for (let n = 1; n <= 3; n++) {
    end = await f.claim(end.wakeAt);
    assert.equal(end.state, "parked", `collection ${n} parks`);
  }
  const error = await f.claim(end.wakeAt).then(() => assert.fail("ended"), (thrown) => thrown);
  assert.deepEqual(error.reason, { kind: "output_unsaved", unread: true });
  assert.equal(mediaFailureCause(error.reason), "platform");
  assert.match(mediaRunError(error.reason).message, /is in the run's files, but could not be read back/);
  assert.deepEqual(failures(f), [1, 2, 3, 4]);
  assert.deepEqual([f.submits.length, f.settled, f.downloads()], [1, [0.125], 1]);
});

test("a run picked up again after its output was saved pays once", async (t) => {
  const held = await heldFiles(t);
  const f = run(held, answering(PNG));
  const submitted = await f.claim();
  await f.claim(submitted.wakeAt);
  // The claim was lost once the output was in the run's files: nothing past the job's receipt was written.
  f.history.length = f.history.findIndex((entry) => entry.type === "pins");
  await held.files.remove("media/out.png");
  assert.equal((await f.claim()).state, "ended");
  assert.deepEqual([f.submits.length, f.settled, f.downloads()], [1, [0.125], 1]);
});

test("an output past the most a file may be ends the run by name with the limit, as no fault of this server", async (t) => {
  const held = await heldFiles(t);
  // Its stated length alone is past the limit: no byte of it is read.
  const f = run(held, () => new Response(PNG, { headers: { "content-type": mime, "content-length": String(SAVE_MAX_BYTES + 1) } }));
  const parked = await f.claim();
  const error = await f.claim(parked.wakeAt).then(() => assert.fail("ended"), (thrown) => thrown);
  assert.deepEqual(error.reason, { kind: "output_unsaved", overMib: 200 });
  assert.equal(mediaFailureCause(error.reason), "refused");
  assert.match(mediaRunError(error.reason).message, /larger than 200 MiB/);
  assert.deepEqual([f.submits.length, f.settled], [1, [0.125]]);
  assert.deepEqual(mediaRunError({ kind: "output_unsaved" }).details, { reason: "platform" }, "any other unsaved output stays this server's");
});
