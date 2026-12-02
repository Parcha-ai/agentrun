// What the runner holds of a synced folder's large files (synced-folder.ts, archil.ts syncStore): a push into a new
// computer reads a file past SYNC_WINDOW_BYTES from the disk in ranges as the tar takes them, never whole and never
// several ahead, and the disk takes a file a sync hands it in pieces as a multipart upload, a part at a time, which puts
// nothing at its key until every part landed. Against a fake disk and a scripted computer; the bytes are compared whole.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { SYNC_WINDOW_BYTES, TarReader } from "@parcha/agentrun-computer";
import { archilWorkspace, runKey } from "../dist/workspace/index.js";
import { holdSynced, storedFolder } from "../dist/workspace/synced-folder.js";
import { FakeArchilDisk, FakeDiskError } from "./fixtures/archil-fake.mjs";

const MiB = 1024 * 1024;
const ROOT = runKey("acme", "r1");
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

/** `size` bytes no two seeds share. */
function bytesOf(seed, size) {
  const bytes = Buffer.allocUnsafe(size);
  for (let i = 0; i < size; i++) bytes[i] = (i * 131 + seed * 977 + (i >> 11)) & 0xff;
  return bytes;
}

/** `bytes` in pieces of `size`. */
async function* piecesOf(bytes, size) {
  for (let at = 0; at < bytes.length; at += size) yield bytes.subarray(at, at + size);
}

/**
 * A computer that takes one tar push into /workspace and lists what it held: each tar.push.write's bytes read as they
 * come (`meter.landed`), each file's hash kept.
 */
function pushedInto(meter) {
  const reader = new TarReader();
  const listed = [];
  const hashes = {};
  return {
    hashes,
    client: {
      async call(method, params) {
        if (method === "tar.push.begin") return { ok: true, value: { id: "push-1" } };
        if (method === "tar.push.write") {
          const bytes = Buffer.from(params.data, "base64");
          meter.landed += bytes.length;
          for (const entry of reader.push(bytes)) {
            if (entry.type === "file") hashes[entry.name] = sha256(entry.body);
            listed.push({ path: `/workspace/${entry.name}`, type: entry.type, size: entry.body?.length ?? 0, mode: entry.mode, mtimeMs: 946_684_800_000 });
          }
          return { ok: true, value: {} };
        }
        if (method === "tar.push.end") return { ok: true, value: { entries: listed.length } };
        if (method === "files.list") return { ok: true, value: { entries: params.path === "/workspace" ? listed : [], truncated: false } };
        return { ok: false, error: { code: "unsupported", message: method } };
      },
      close() {},
    },
  };
}

test("a push into a new computer reads a large file in ranges as the tar takes them: what it holds is a window, never the files, and each lands byte for byte", async () => {
  const disk = new FakeArchilDisk();
  disk.pageSize = 1000;
  const store = archilWorkspace(disk, ROOT).syncStore();
  const files = {
    "a.bin": bytesOf(1, 40 * MiB + 3),
    "b.bin": bytesOf(2, 40 * MiB),
    "d/c.bin": bytesOf(3, 24 * MiB + 511),
    "d/small.txt": Buffer.from("small"),
    "e.bin": bytesOf(4, 6 * MiB),
    "f.txt": Buffer.from("f"),
  };
  for (const [path, body] of Object.entries(files)) assert.deepEqual(await store.put(path, body), { ok: true, value: undefined });
  // The bytes read from the disk, and those the computer took, the most read and not yet taken at once.
  const meter = { read: 0, landed: 0, peak: 0 };
  const getRange = disk.getRange.bind(disk);
  disk.getRange = async (key, range) => {
    const got = await getRange(key, range);
    meter.read += got.body.length;
    meter.peak = Math.max(meter.peak, meter.read - meter.landed);
    return got;
  };
  const computer = pushedInto(meter);
  await holdSynced(store, computer.client, await storedFolder(store));
  assert.deepEqual(computer.hashes, Object.fromEntries(Object.entries(files).map(([path, body]) => [path, sha256(body)])));
  // No file is read whole: a range is a few MiB.
  const ranges = disk.calls.filter((call) => call.op === "getRange" && call.key.endsWith("/a.bin")).map((call) => call.range);
  assert.ok(ranges.length > 1, `a.bin in ${ranges.length} ranged reads`);
  assert.ok(meter.peak <= SYNC_WINDOW_BYTES, `held ${(meter.peak / MiB).toFixed(1)} MiB of the folder at once, more than the ${SYNC_WINDOW_BYTES / MiB} MiB window`);
});

test("the disk takes a file in pieces as a multipart upload of 8 MiB parts, or one put where it is one part; nothing is at its key until it completes", async () => {
  const disk = new FakeArchilDisk();
  const store = archilWorkspace(disk, ROOT).syncStore();
  const big = bytesOf(5, 20 * MiB + 5);
  assert.deepEqual(await store.putStream("d/big.bin", big.length, piecesOf(big, 512 * 1024)), { ok: true, value: undefined });
  const key = `${ROOT}/d/big.bin`;
  assert.equal(sha256(disk.files.get(key)), sha256(big));
  const ops = disk.calls.filter((call) => call.key === key);
  assert.deepEqual(ops.map((call) => [call.op, call.size ?? call.parts]), [
    ["createUpload", undefined],
    ["uploadPart", 8 * MiB],
    ["uploadPart", 8 * MiB],
    ["uploadPart", 4 * MiB + 5],
    ["completeUpload", 3],
  ]);
  assert.equal(disk.uploads.size, 0);
  const small = bytesOf(6, 3 * MiB);
  assert.deepEqual(await store.putStream("small.bin", small.length, piecesOf(small, 1000)), { ok: true, value: undefined });
  assert.deepEqual(disk.calls.filter((call) => call.key === `${ROOT}/small.bin`).map((call) => call.op), ["putObject"]);
  assert.equal(sha256(disk.files.get(`${ROOT}/small.bin`)), sha256(small));
});

test("a multipart put under folders the disk has not made makes them and goes on from where it stopped", async () => {
  const disk = new FakeArchilDisk();
  disk.parentless = true;
  const store = archilWorkspace(disk, ROOT).syncStore();
  await store.mkdir("x");
  const big = bytesOf(7, 17 * MiB);
  assert.deepEqual(await store.putStream("x/new/deeper/big.bin", big.length, piecesOf(big, 300_000)), { ok: true, value: undefined });
  assert.equal(sha256(disk.files.get(`${ROOT}/x/new/deeper/big.bin`)), sha256(big));
  assert.deepEqual(disk.calls.filter((call) => call.op === "createUpload").length, 2, "the first refused 404, the second made");
});

test("a part the disk refuses fails the put in words and aborts the upload; a computer's read that fails part way is thrown as it is: either way what was there stays", async () => {
  const disk = new FakeArchilDisk();
  const store = archilWorkspace(disk, ROOT).syncStore();
  await store.put("f.bin", Buffer.from("before"));
  const key = `${ROOT}/f.bin`;
  const uploadPart = disk.uploadPart.bind(disk);
  disk.uploadPart = async (k, id, n, body) => {
    if (n === 2) throw new FakeDiskError(400, "InvalidRequest", "part refused");
    return uploadPart(k, id, n, body);
  };
  const big = bytesOf(8, 20 * MiB);
  const refused = await store.putStream("f.bin", big.length, piecesOf(big, MiB));
  assert.equal(refused.ok, false);
  assert.match(refused.error.message, /^put "f.bin": Archil answered with an error/, "in serve's words, as any put the disk refuses");
  assert.equal(Buffer.from(disk.files.get(key)).toString(), "before");
  assert.ok(disk.calls.some((call) => call.op === "abortUpload" && call.key === key));
  assert.equal(disk.uploads.size, 0);
  disk.uploadPart = uploadPart;
  const broke = new Error("the computer's read failed");
  async function* failing() {
    yield* piecesOf(big.subarray(0, 18 * MiB), MiB);
    throw broke;
  }
  await assert.rejects(store.putStream("f.bin", big.length, failing()), (error) => error === broke);
  assert.equal(Buffer.from(disk.files.get(key)).toString(), "before");
  assert.equal(disk.uploads.size, 0, "aborted");
});
