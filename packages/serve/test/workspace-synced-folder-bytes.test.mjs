// What the runner holds of a synced folder's large files (synced-folder.ts, archil.ts syncStore): a push into a new
// computer reads a file past SYNC_WINDOW_BYTES from the disk as one read's body streams, as the tar takes it, never whole
// and never several ahead, and the disk takes a file a sync hands it in pieces as a multipart upload, a part at a time, which puts
// nothing at its key until every part landed. Against a fake disk and a scripted computer; the bytes are compared whole.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { test } from "node:test";
import { SYNC_WINDOW_BYTES, syncBudget, TarReader } from "@parcha/agentrun-computer";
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
 * A computer that takes tar pushes into /workspace and lists what they held: each tar.push.write's bytes read as they
 * come (`meter.landed`), each file's hash kept, each push's entries by name (`pushes`), those not ended yet (`open`).
 */
function pushedInto(meter) {
  const readers = new Map();
  const pushes = [];
  const listed = [];
  const hashes = {};
  return {
    hashes,
    pushes,
    open: readers,
    client: {
      async call(method, params) {
        if (method === "tar.push.begin") {
          const id = `push-${pushes.push([])}`;
          readers.set(id, { tar: new TarReader(), names: pushes.at(-1) });
          return { ok: true, value: { id } };
        }
        if (method === "tar.push.write") {
          const bytes = Buffer.from(params.data, "base64");
          meter.landed += bytes.length;
          const { tar, names } = readers.get(params.id);
          for (const entry of tar.push(bytes)) {
            names.push(entry.name);
            if (entry.type === "file") hashes[entry.name] = sha256(entry.body);
            listed.push({ path: `/workspace/${entry.name}`, type: entry.type, size: entry.body?.length ?? 0, mode: entry.mode, mtimeMs: 946_684_800_000 });
          }
          return { ok: true, value: {} };
        }
        if (method === "tar.push.end") readers.delete(params.id);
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

/** `count` files of 17 MiB under "d/", each past the window, and one small one, on a disk; `reading` counts the large reads
 *  under way, and each waits after its first chunk while `gate(path)` answers a promise. */
async function largeFolder(count, { root = ROOT, gate = () => undefined, reading = { now: 0, peak: 0, bytes: 0 } } = {}) {
  const disk = new FakeArchilDisk();
  disk.pageSize = 1000;
  const inner = archilWorkspace(disk, root).syncStore();
  const files = { "small.txt": Buffer.from("small") };
  for (let i = 0; i < count; i++) files[`d/${i}.bin`] = bytesOf(20 + i, 17 * MiB);
  for (const [path, body] of Object.entries(files)) assert.deepEqual(await inner.put(path, body), { ok: true, value: undefined });
  const store = {
    ...inner,
    async *read(path, size, signal) {
      const large = size > SYNC_WINDOW_BYTES;
      if (large) reading.peak = Math.max(reading.peak, ++reading.now);
      let first = true;
      try {
        for await (const chunk of inner.read(path, size, signal)) {
          reading.bytes += chunk.length;
          yield chunk;
          const wait = first && large ? gate(path) : undefined;
          if (wait) await Promise.race([wait, new Promise((_, reject) => signal?.addEventListener("abort", () => reject(signal.reason), { once: true }))]);
          first = false;
        }
      } finally {
        if (large) reading.now--;
      }
    },
  };
  return { disk, store, files, reading, hashes: Object.fromEntries(Object.entries(files).map(([path, body]) => [path, sha256(body)])) };
}
const until = async (done, what) => {
  for (const end = Date.now() + 20_000; !done(); await new Promise((resolve) => setTimeout(resolve, 5))) if (Date.now() > end) assert.fail(`never: ${what}`);
};
const settled = () => new Promise((resolve) => setTimeout(resolve, 150));

test("a folder's large files go in four at once, their directories before them and the rest after; each is read once and lands byte for byte", async () => {
  let open;
  const gated = new Promise((resolve) => (open = resolve));
  const { store, reading, hashes, files } = await largeFolder(6, { gate: () => gated });
  const computer = pushedInto({ landed: 0 });
  const held = holdSynced(store, computer.client, await storedFolder(store));
  await until(() => reading.now === 4, "four large files read at once");
  await settled();
  assert.equal(reading.now, 4, "the fifth waits");
  assert.equal(computer.hashes["small.txt"], undefined, "the rest waits for them");
  open();
  await held;
  assert.equal(reading.peak, 4);
  assert.deepEqual(computer.hashes, hashes);
  assert.equal(reading.bytes, Object.values(files).reduce((sum, body) => sum + body.length, 0), "no byte read twice");
  assert.deepEqual(computer.pushes[0], ["d"]);
  assert.deepEqual(computer.pushes.at(-1), ["d", "small.txt"]);
  assert.equal(computer.open.size, 0);
});

/** Openings of `count` folders of `files` large files whose reads wait for `gated`, once `reads` of them are under way. */
async function busy(count, files, gated, reads) {
  const reading = { now: 0, peak: 0, bytes: 0 };
  const folders = await Promise.all(Array.from({ length: count }, (_, n) => largeFolder(files, { gate: () => gated, reading, root: runKey("acme", `busy-${n}`) })));
  const computers = folders.map(() => pushedInto({ landed: 0 }));
  const held = folders.map(async ({ store }, i) => holdSynced(store, computers[i].client, await storedFolder(store)));
  await until(() => reading.now === reads, `${reads} large files read at once`);
  await settled();
  assert.equal(reading.now, reads);
  return { reading, folders, computers, held };
}

test("folders opened at once each read one large file and eight more between them, and a save of another run waits for none of them", async () => {
  let open;
  const { reading, folders, computers, held } = await busy(4, 5, new Promise((resolve) => (open = resolve)), 4 + 8);
  assert.equal(syncBudget.held, 0, "what saves are granted from is untouched");
  (await syncBudget.acquire(syncBudget.capacity))();
  open();
  await Promise.all(held);
  assert.equal(reading.peak, 12);
  for (const [i, computer] of computers.entries()) assert.deepEqual(computer.hashes, folders[i].hashes);
});

test("beside computers that take nothing more, another folder still goes in whole; one stopped, or failed, while its other files wait gives their places back", async () => {
  let open;
  const { held } = await busy(3, 4, new Promise((resolve) => (open = resolve)), 3 + 8);
  const waited = { now: 0, peak: 0, bytes: 0 };
  const folder = await largeFolder(4, { reading: waited, root: runKey("acme", "other") });
  const stored = await storedFolder(folder.store);
  const beside = pushedInto({ landed: 0 });
  await holdSynced(folder.store, beside.client, stored);
  assert.deepEqual(beside.hashes, folder.hashes);
  assert.equal(waited.peak, 1, "one at a time while the others' turns are taken");
  for (const end of ["stopped", "failed"]) {
    const computer = pushedInto({ landed: 0 });
    const stop = new AbortController();
    let fail;
    const never = new Promise((_, reject) => (fail = reject));
    never.catch(() => undefined);
    const read = [];
    const store = { ...folder.store, async *read(path, size, signal) { read.push(path); yield new Uint8Array(1); await Promise.race([never, new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason)))]); } };
    const refused = assert.rejects(holdSynced(store, computer.client, stored, stop.signal), end === "failed" ? /the disk failed it/ : /aborted|stopped/);
    await until(() => computer.open.size === 4 && read.length === 1, "one read, three waiting");
    if (end === "failed") fail(new Error("the disk failed it"));
    else stop.abort(new Error("stopped"));
    await refused;
    assert.equal(computer.open.size, 0);
    assert.deepEqual(read, ["d/0.bin"], "nothing that waited was read");
  }
  open();
  await Promise.all(held);
  // Every turn was given back: two folders have six extra files on their way again.
  let on;
  const again = await busy(2, 4, new Promise((resolve) => (on = resolve)), 8);
  on();
  await Promise.all(again.held);
});

for (const [name, spoil] of [
  ["one the disk fails", ({ store }) => ({ store: { ...store, async *read(path, size, signal) { if (path === "d/2.bin") throw new Error("the disk failed it"); yield* store.read(path, size, signal); } }, says: /the disk failed it/ })],
  ["a stop", () => { const stop = new AbortController(); setTimeout(() => stop.abort(new Error("stopped")), 300); return { signal: stop.signal, says: /aborted|stopped/ }; }],
  ["a computer that went", ({ computer }) => ({ client: { close() {}, call: async (method, params) => (computer.hashes.gone ||= method === "tar.push.write" && computer.open.size === 4) ? { ok: false, error: { code: "gone", message: "it went" } } : computer.client.call(method, params) }, says: /it went/ })],
]) test(`${name} in the middle of the large files ends the opening once: no listing, no small file, every read and push over`, async () => {
  const folder = await largeFolder(6, { gate: (path) => (path === "d/0.bin" ? undefined : new Promise(() => {})) });
  const computer = pushedInto({ landed: 0 });
  const { store = folder.store, client = computer.client, signal, says } = spoil({ store: folder.store, computer });
  const calls = [];
  const seen = { close() {}, call: (method, params, options) => (calls.push(method), client.call(method, params, options)) };
  await assert.rejects(holdSynced(store, seen, await storedFolder(folder.store), signal), says);
  const then = calls.length;
  assert.ok(!calls.includes("files.list"), "never taken for a whole folder");
  assert.equal(computer.hashes["small.txt"], undefined);
  if (name !== "a computer that went") assert.equal(computer.open.size, 0, "each push ended");
  await settled();
  assert.equal(calls.length, then, "nothing goes to the computer after the answer");
  assert.equal(folder.reading.now, 0, "no read left");
  // Every turn it held is given back: three folders have all eight extra files on their way.
  let open;
  const next = await busy(3, 4, new Promise((resolve) => (open = resolve)), 3 + 8);
  open();
  await Promise.all(next.held);
  for (const [i, other] of next.computers.entries()) assert.deepEqual(other.hashes, next.folders[i].hashes);
});

test("a push tells what it moved, and its waits for the disk and for the computer apart; one that failed tells nothing", async () => {
  const disk = new FakeArchilDisk();
  const store = archilWorkspace(disk, ROOT).syncStore();
  for (const [path, size] of [["a.bin", 17 * MiB], ["d/b.txt", 5], ["empty", 0]]) await store.put(path, bytesOf(9, size));
  const later = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const pushed = async (diskMs, computerMs, refuse, slowAt = "tar.push.end") => {
    const slow = { ...store, async *read(path, size, signal) { if (size > SYNC_WINDOW_BYTES) await later(diskMs); yield* store.read(path, size, signal); } };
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
// Played once more on this commit.
