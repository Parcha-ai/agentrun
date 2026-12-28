// What the runner holds of a synced folder's large files (synced-folder.ts, archil.ts syncStore): a push into a new
// computer reads a file past SYNC_WINDOW_BYTES from the disk as one read's body streams, as the tar takes it, never whole
// and never several ahead, and the disk takes a file a sync hands it in pieces as a multipart upload, a part at a time, which puts
// nothing at its key until every part landed. Against a fake disk and a scripted computer; the bytes are compared whole.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { test } from "node:test";
import { SYNC_WINDOW_BYTES, TarReader } from "@parcha/agentrun-computer";
import { archilDisk, archilWorkspace, runKey } from "../dist/workspace/index.js";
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

test("a push into a new computer reads a large file as one streamed read the tar takes as it comes: what it holds is a window, never the files, and each lands byte for byte", async () => {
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
  const getRangeStream = disk.getRangeStream.bind(disk);
  disk.getRangeStream = async function* (key, range) {
    for await (const chunk of getRangeStream(key, range)) {
      meter.read += chunk.length;
      meter.peak = Math.max(meter.peak, meter.read - meter.landed);
      yield chunk;
    }
  };
  const computer = pushedInto(meter);
  await holdSynced(store, computer.client, await storedFolder(store));
  assert.deepEqual(computer.hashes, Object.fromEntries(Object.entries(files).map(([path, body]) => [path, sha256(body)])));
  // Each file is one read, its body handed on as it streams.
  assert.deepEqual(disk.calls.filter((call) => call.op === "getRangeStream" && call.key.endsWith("/a.bin")).map((call) => call.range), [`bytes=0-${40 * MiB + 2}`]);
  assert.ok(meter.peak <= SYNC_WINDOW_BYTES, `held ${(meter.peak / MiB).toFixed(1)} MiB of the folder at once, more than the ${SYNC_WINDOW_BYTES / MiB} MiB window`);
});

test("a push tells what it moved, and its waits for the disk and for the computer apart; one that failed tells nothing", async () => {
  const disk = new FakeArchilDisk();
  const store = archilWorkspace(disk, ROOT).syncStore();
  for (const [path, size] of [["a.bin", 17 * MiB], ["d/b.txt", 5], ["empty", 0]]) await store.put(path, bytesOf(9, size));
  const later = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const pushed = async (diskMs, computerMs, refuse, slowAt = "tar.push.end") => {
    const slow = { ...store, async *read(path, size, signal) { await later(diskMs); yield* store.read(path, size, signal); } };
    const { client } = pushedInto({ landed: 0 });
    const call = async (method, params) => {
      if (method === slowAt) await later(computerMs);
      return refuse && method === "tar.push.end" ? { ok: false, error: { code: "gone", message: "it went" } } : client.call(method, params);
    };
    const told = [];
    await holdSynced(slow, { call, close() {} }, await storedFolder(store), undefined, (figures) => told.push(figures)).catch(() => undefined);
    return told;
  };
  const [disked, computed, listed, failed] = await Promise.all([pushed(1_500, 0), pushed(0, 1_500), pushed(0, 1_500, false, "files.list"), pushed(0, 0, true)]);
  for (const told of [disked, computed, listed]) {
    assert.equal(told.length, 1);
    assert.deepEqual({ files: told[0].files, bytes: told[0].bytes, largest: told[0].largest }, { files: 3, bytes: 17 * MiB + 5, largest: 17 * MiB });
  }
  assert.ok(disked[0].diskMs >= 1_490 && disked[0].diskMs > disked[0].computerMs, JSON.stringify(disked[0]));
  for (const [told] of [computed, listed]) assert.ok(told.computerMs >= 1_490 && told.computerMs > told.diskMs, JSON.stringify(told));
  assert.deepEqual(failed, []);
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

test("archil-disk: a streamed ranged read is one request whose body is handed on as it comes, a gateway that ignores Range too; it gives up on an endpoint that pauses, never on a caller that does, and a try that timed out leaves the next one whole", async () => {
  const BIG = 6 * MiB;
  const seen = [];
  const server = createServer((request, response) => {
    if (request.url === "/") { response.writeHead(404); return response.end(); }
    seen.push([request.url, request.headers.range]);
    if (request.url === "/api/disks/dsk-0000000000000002") {
      response.writeHead(200, { "content-type": "application/json" });
      return response.end(JSON.stringify({ success: true, data: { id: "dsk-0000000000000002", name: "dev", organization: "o", status: "ready", provider: "aws", region: "aws-us-east-1", createdAt: "2026-11-08T00:00:00Z" } }));
    }
    if (request.url.endsWith("/ignores.bin")) {
      // A gateway that ignores Range and sends the whole object.
      response.writeHead(200, { "content-length": String(BIG) });
      return response.end(bytesOf(9, BIG));
    }
    if (request.url.endsWith("/ranged.bin")) {
      response.writeHead(206, { "content-range": "bytes 2-5/10" });
      return response.end("2345");
    }
    if (request.url.endsWith("/past.bin")) {
      response.writeHead(416);
      return response.end();
    }
    if (request.url.endsWith("/slow-first.bin")) {
      // The first try sends no headers before the timeout; the next answers.
      if (seen.filter(([url]) => url.endsWith("/slow-first.bin")).length === 1) return;
      response.writeHead(206, { "content-range": "bytes 0-4/5" });
      return response.end("again");
    }
    if (request.url.endsWith("/pauses.bin")) {
      response.writeHead(206, { "content-range": "bytes 0-9/10" });
      return response.write("01234");
    }
    response.writeHead(404);
    response.end();
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const disk = archilDisk({ disk: "dsk-0000000000000002", region: "aws-us-east-1", key: () => "loopback-dummy", baseUrl: base, s3BaseUrl: `${base}/`, readTimeoutMs: 300 });
    const read = async (key, range, pause = 0) => {
      const parts = [];
      for await (const chunk of disk.getRangeStream(key, range)) {
        parts.push(Buffer.from(chunk));
        if (pause > 0) await new Promise((resolve) => setTimeout(resolve, pause));
      }
      return parts;
    };
    // The caller pauses past the timeout between chunks: the read goes on, since only the endpoint's pauses count.
    const whole = await read("agents/a/ignores.bin", `bytes=0-${BIG - 1}`, 40);
    assert.ok(whole.length > 1, `in ${whole.length} chunks`);
    assert.equal(sha256(Buffer.concat(whole)), sha256(bytesOf(9, BIG)));
    assert.equal(seen.filter(([url]) => url.endsWith("/ignores.bin")).length, 1, "one request for the whole file");
    assert.equal(Buffer.concat(await read("agents/a/ignores.bin", "bytes=5-9")).toString("hex"), bytesOf(9, 10).subarray(5).toString("hex"), "a 200 that ignored the range: its slice");
    assert.equal(Buffer.concat(await read("agents/a/ranged.bin", "bytes=2-5")).toString(), "2345");
    assert.deepEqual(await read("agents/a/past.bin", "bytes=10-19"), []);
    await assert.rejects(read("agents/a/pauses.bin", "bytes=0-9"), /sent nothing of agents\/a\/pauses\.bin for 300 ms/);
    // A try that timed out before its headers leaves the next try a signal of its own.
    assert.equal(Buffer.concat(await read("agents/a/slow-first.bin", "bytes=0-4")).toString(), "again");
    assert.equal(seen.filter(([url]) => url.endsWith("/slow-first.bin")).length, 2);
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
});

test("pieces that end short of the size given, or run past it, are refused before anything is committed: what was there stays", async () => {
  const disk = new FakeArchilDisk();
  const store = archilWorkspace(disk, ROOT).syncStore();
  await store.put("f.bin", Buffer.from("before"));
  const key = `${ROOT}/f.bin`;
  const big = bytesOf(10, 20 * MiB);
  for (const [given, body, words] of [
    [big.length, big.subarray(0, 12 * MiB), /^put "f\.bin": its pieces came to 12582912 bytes, not the 20971520 it was given as; nothing was put$/],
    [big.length, big.subarray(0, 3 * MiB), /^put "f\.bin": its pieces came to 3145728 bytes, not the 20971520 it was given as; nothing was put$/],
    [10 * MiB, big, /^put "f\.bin": its pieces came to more than 10485760 bytes, not the 10485760 it was given as; nothing was put$/],
    [5, Buffer.alloc(0), /^put "f\.bin": its pieces came to 0 bytes, not the 5 it was given as; nothing was put$/],
  ]) {
    const refused = await store.putStream("f.bin", given, piecesOf(body, MiB));
    assert.equal(refused.ok, false);
    assert.match(refused.error.message, words);
    assert.equal(Buffer.from(disk.files.get(key)).toString(), "before");
    assert.equal(disk.uploads.size, 0, "any upload begun was aborted");
  }
  assert.ok(!disk.calls.some((call) => call.op === "completeUpload" && call.key === key));
});
