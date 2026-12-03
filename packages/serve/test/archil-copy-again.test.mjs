// A run's files copied into its folder on Archil at its start (uploads-archil.ts place), when Archil's gateway resets
// streams: the server's one HTTP/2 connection to Archil's S3 host resets its streams with 3 or more large writes in
// flight, and the SDK's putObject sent the parts of a file over 16 MiB 4 at a time, so two such files copied at once
// were 8. Here a write sends its parts one at a time (archil-disk.ts PARTS_AT_ONCE), and a copy that got no
// answer, or a 429 or 5xx, is made once more (copyAgain), never past the start's deadline and never after a 4xx.
// Over a loopback S3 server (real SDK, real HTTP) and the Archil fake: nothing leaves this process.
import assert from "node:assert/strict";
import diagnostics from "node:diagnostics_channel";
import { createServer } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { saveArchilSettings } from "../dist/archil-settings.js";
import { ApiError } from "../dist/errors.js";
import { openSqliteStore } from "../dist/store/sqlite/store.js";
import { archilUploads, copyAgain } from "../dist/uploads-archil.js";
import { archilDisk, archilWorkspace, WorkspaceError } from "../dist/workspace/index.js";
import { ArchilDiskMissing } from "../dist/workspace/archil-disk.js";
import { archilControlFetch } from "./archil-control-fake.mjs";
import { FakeArchilDisk } from "./fixtures/archil-fake.mjs";

// Node 22's runner ends a test whose only wait is an unref'd timer (the SDK's retry pauses): hold the loop open.
const keepAlive = setInterval(() => {}, 1_000);
after(() => clearInterval(keepAlive));

const DISK = "dsk-0000000000000001";
/** A fake Archil account key: the fake control plane takes any. */
const FAKE_ARCHIL = "fake-test-key-archil-unit-01";
const MiB = 1024 * 1024;

/** A loopback S3 endpoint and control plane for disk DISK, in memory: plain PUTs and multipart uploads. Each part PUT
 *  is answered `partMs` after its body arrived; `parts` counts them. `resetPart(n)`, when it says so, drops the
 *  connection of the n-th part PUT (from 1) before any answer: a stream the gateway reset. */
async function s3(t, { partMs = 40, resetPart = () => false } = {}) {
  const objects = new Map();
  const uploads = new Map();
  const counts = { parts: 0 };
  let uploadIds = 0;
  const server = createServer((request, response) => {
    const url = new URL(request.url, "http://loopback");
    const query = Object.fromEntries(url.searchParams);
    const part = request.method === "PUT" && query.uploadId !== undefined;
    const chunks = [];
    request.on("data", (chunk) => chunks.push(chunk));
    request.on("end", async () => {
      const body = Buffer.concat(chunks);
      const xml = (status, value) => { response.writeHead(status, { "content-type": "application/xml" }); response.end(value); };
      if (request.method === "GET" && url.pathname === `/api/disks/${DISK}`) {
        response.writeHead(200, { "content-type": "application/json" });
        return response.end(JSON.stringify({ success: true, data: { id: DISK, name: "dev", organization: "o", status: "ready", provider: "aws", region: "aws-us-east-1", createdAt: "2026-11-08T00:00:00Z" } }));
      }
      if (!url.pathname.startsWith(`/${DISK}/`)) { response.writeHead(404); return response.end(); }
      const key = url.pathname.slice(DISK.length + 2).split("/").map(decodeURIComponent).join("/");
      if (request.method === "POST" && "uploads" in query) {
        const id = `up-${++uploadIds}`;
        uploads.set(id, { key, parts: new Map() });
        return xml(200, `<?xml version="1.0" encoding="UTF-8"?><InitiateMultipartUploadResult><Bucket>${DISK}</Bucket><Key>${key}</Key><UploadId>${id}</UploadId></InitiateMultipartUploadResult>`);
      }
      if (part) {
        const n = ++counts.parts;
        await new Promise((resolve) => setTimeout(resolve, partMs));
        if (resetPart(n)) return response.socket.destroy();
        uploads.get(query.uploadId)?.parts.set(Number(query.partNumber), body);
        response.writeHead(200, { etag: `"part-${query.partNumber}"` });
        return response.end();
      }
      if (request.method === "POST" && query.uploadId !== undefined) {
        const upload = uploads.get(query.uploadId);
        if (upload === undefined) return xml(404, "<Error><Code>NoSuchUpload</Code></Error>");
        const numbers = [...body.toString("utf8").matchAll(/<PartNumber>(\d+)<\/PartNumber>/g)].map((match) => Number(match[1]));
        objects.set(key, Buffer.concat(numbers.map((n) => upload.parts.get(n))));
        uploads.delete(query.uploadId);
        return xml(200, `<?xml version="1.0" encoding="UTF-8"?><CompleteMultipartUploadResult><Bucket>${DISK}</Bucket><Key>${key}</Key><ETag>"whole"</ETag></CompleteMultipartUploadResult>`);
      }
      if (request.method === "DELETE" && query.uploadId !== undefined) {
        uploads.delete(query.uploadId);
        response.writeHead(204);
        return response.end();
      }
      if (request.method === "PUT") {
        objects.set(key, body);
        response.writeHead(200, { etag: '"one"' });
        return response.end();
      }
      xml(405, "<Error><Code>MethodNotAllowed</Code></Error>");
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => { server.closeAllConnections(); server.close(resolve); }));
  const base = `http://127.0.0.1:${server.address().port}`;
  const disk = archilDisk({ disk: DISK, region: "aws-us-east-1", key: async () => "loopback-dummy", baseUrl: base, s3BaseUrl: `${base}/` });
  return { disk, objects, uploads, counts };
}

/** The part PUTs the SDK has asked its HTTP client for and not yet had answered, counted at the client (undici's
 *  diagnostics channels): on Archil's HTTP/2 connection each is a stream open at once. A loopback server speaks
 *  HTTP/1.1 over the SDK's one connection, so it sees them one by one; the client's count is the one that matters. */
function partsAsked(t) {
  const open = new Set();
  const counts = { peak: 0 };
  const isPart = (request) => request.method === "PUT" && String(request.path).includes("uploadId=");
  const create = ({ request }) => {
    if (!isPart(request)) return;
    open.add(request);
    counts.peak = Math.max(counts.peak, open.size);
  };
  const done = ({ request }) => open.delete(request);
  const channels = [["undici:request:create", create], ["undici:request:trailers", done], ["undici:request:error", done]];
  for (const [name, fn] of channels) diagnostics.subscribe(name, fn);
  t.after(() => { for (const [name, fn] of channels) diagnostics.unsubscribe(name, fn); });
  return counts;
}

test("putObject above 16 MiB sends its parts one at a time: two 40 MiB writes at once ask for at most 2 part PUTs at once, never the SDK's 4 each", async (t) => {
  const { disk, objects, counts } = await s3(t, { partMs: 20 });
  const asked = partsAsked(t);
  const a = Buffer.alloc(40 * MiB, 0x61);
  const b = Buffer.alloc(40 * MiB, 0x62);
  await Promise.all([disk.putObject("runs/r1/work/inputs/a.bin", a), disk.putObject("runs/r1/work/inputs/b.bin", b)]);
  assert.ok(counts.parts >= 6, `both files went in parts (${counts.parts})`);
  assert.equal(asked.peak, 2, "one part of each file asked for at a time");
  assert.equal(Buffer.compare(objects.get("runs/r1/work/inputs/a.bin"), a), 0, "a whole");
  assert.equal(Buffer.compare(objects.get("runs/r1/work/inputs/b.bin"), b), 0, "b whole");
});

test("a part whose stream is reset past the SDK's own retries fails the write in prod's words (Archil answered with an error), and copyAgain takes it as worth one more try", async (t) => {
  // The SDK tries a part 4 times (3 retries): every try of the first part is reset.
  const { disk } = await s3(t, { partMs: 1, resetPart: (n) => n <= 4 });
  const ws = archilWorkspace(disk, "runs/r1/work", { tell: { runId: "r1", log: () => {} } });
  const error = await ws.write("inputs/triton.whl.02.part", Buffer.alloc(20 * MiB, 0x63)).then(() => undefined, (failure) => failure);
  assert.ok(error instanceof WorkspaceError, String(error));
  assert.equal(error.code, "UNAVAILABLE");
  assert.match(error.message, /Archil answered with an error/, "the words the refused starts carried");
  assert.equal(copyAgain(error), true, "a call that got no answer is tried again");
  await ws.write("inputs/triton.whl.02.part", Buffer.alloc(20 * MiB, 0x63));
});

test("copyAgain: a lost connection, a reset stream, a 429 or a 5xx is tried again; a 4xx, a held folder, a disk not there, a file not there, or a failure with no network sign is not", () => {
  const unavailable = (cause) => new WorkspaceError("UNAVAILABLE", "write \"x\": Archil answered with an error", { path: "x", cause });
  const status = (code, s3Code) => Object.assign(new Error(`S3 PutObject failed: ${code}`), { status: code, code: s3Code });
  const reset = Object.assign(new Error("Stream closed with error code NGHTTP2_ENHANCE_YOUR_CALM"), { code: "ERR_HTTP2_STREAM_ERROR" });
  assert.equal(copyAgain(unavailable(new TypeError("fetch failed", { cause: reset }))), true, "a reset stream");
  assert.equal(copyAgain(unavailable(new TypeError("fetch failed", { cause: Object.assign(new Error("other side closed"), { code: "UND_ERR_SOCKET" }) }))), true, "a closed socket");
  assert.equal(copyAgain(unavailable(Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" }))), true, "a reset connection");
  assert.equal(copyAgain(unavailable(status(503, "SlowDown"))), true, "503");
  assert.equal(copyAgain(unavailable(status(500, "InternalError"))), true, "500");
  assert.equal(copyAgain(unavailable(status(429, "TooManyRequests"))), true, "429");
  assert.equal(copyAgain(unavailable(status(400, "InvalidPart"))), false, "400");
  assert.equal(copyAgain(unavailable(status(403, "AccessDenied"))), false, "403");
  assert.equal(copyAgain(unavailable(Object.assign(new Error("held"), { status: 409 }))), false, "a held folder (409)");
  assert.equal(copyAgain(unavailable(new ArchilDiskMissing(DISK, "aws-us-east-1", "404", { cause: status(404, "NoSuchKey") }))), false, "a disk not there");
  assert.equal(copyAgain(unavailable(new Error("boom"))), false, "no network sign");
  assert.equal(copyAgain(new WorkspaceError("NOT_FOUND", "\"x\" is not there", { path: "x" })), false, "not UNAVAILABLE");
  assert.equal(copyAgain(new Error("fetch failed")), false, "not a WorkspaceError");
});

/** Mode 2's uploads over the Archil fake, each disk's putObject failing as `fail(key, tries)` says, or as it resolves
 *  (`tries`: the puts of that key so far, this one counted), before it reaches the fake. */
async function mode2(t, { fail = () => undefined, placeTimeoutMs } = {}) {
  const dir = await mkdtemp(join(process.env.TMPDIR ?? tmpdir(), "archil-copy-again-"));
  const store = await openSqliteStore({ dataDir: dir });
  t.after(async () => { await store.close(); await rm(dir, { recursive: true, force: true }); });
  await saveArchilSettings(store, { region: "aws-us-east-1", s3Url: "https://s3.green.us-east-1.aws.prod.archil.com" });
  const disks = new Map();
  const puts = new Map();
  const wrap = (disk) => new Proxy(disk, {
    get(target, name) {
      const value = Reflect.get(target, name, target);
      if (name === "putObject") return async (key, body) => {
        const tries = (puts.get(key) ?? 0) + 1;
        puts.set(key, tries);
        const failure = key.includes("/inputs/") ? await fail(key, tries) : undefined;
        if (failure) throw failure;
        return value.call(target, key, body);
      };
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  const diskOf = (id) => {
    if (!disks.has(id)) disks.set(id, Object.assign(new FakeArchilDisk(), { id }));
    return wrap(disks.get(id));
  };
  const control = archilControlFetch({ region: "aws-us-east-1" });
  const files = archilUploads({ store, sealKey: undefined, env: { ARCHIL_API_KEY: FAKE_ARCHIL }, control: { baseUrl: control.baseUrl, fetch: control.fetch, makeDisk: ({ disk }) => diskOf(disk) }, ...(placeTimeoutMs ? { placeTimeoutMs } : {}) });
  const uploads = await files.here(true);
  const ids = [];
  for (const name of ["head-smoke3.tar", "wheels/triton.whl.02.part"]) ids.push((await (await uploads.take(new URLSearchParams({ path: name }), "application/octet-stream", [Buffer.from(name)])).commit()).file.file_id);
  const launch = { input: { content: "x" }, title: "x", place: { mode: "runner" }, files: ids };
  const inputs = () => [...disks.values()].flatMap((disk) => [...disk.files.keys()]).filter((key) => key.includes("/work/inputs/")).sort();
  const putsOf = (suffix) => [...puts].filter(([key]) => key.endsWith(suffix)).reduce((sum, [, n]) => sum + n, 0);
  return { files, launch, inputs, putsOf };
}

const resetStream = () => new TypeError("fetch failed", { cause: Object.assign(new Error("Stream closed with error code NGHTTP2_ENHANCE_YOUR_CALM"), { code: "ERR_HTTP2_STREAM_ERROR" }) });

test("a start whose file copy got no answer once copies it again and starts; Archil's words are logged under the run's id", async (t) => {
  const lines = [];
  t.mock.method(console, "error", (line) => lines.push(String(line)));
  const { files, launch, inputs, putsOf } = await mode2(t, { fail: (key, tries) => (key.endsWith("triton.whl.02.part") && tries === 1 ? resetStream() : undefined) });
  const placed = await files.place("run-again", "agent-again", launch);
  assert.equal(placed.launch.filesPlaced, true, "the start goes on");
  assert.deepEqual(inputs().map((key) => key.split("/work/")[1]), ["inputs/head-smoke3.tar", "inputs/wheels/triton.whl.02.part"]);
  assert.equal(putsOf("triton.whl.02.part"), 2, "the failed file written twice");
  assert.equal(putsOf("head-smoke3.tar"), 1, "the other once");
  assert.ok(lines.some((line) => line.includes("run run-again files: other: fetch failed")), `logged under the run: ${JSON.stringify(lines)}`);
});

test("a copy that fails twice refuses the start in prod's words after two tries, and what it wrote is removed", async (t) => {
  t.mock.method(console, "error", () => {});
  const { files, launch, inputs, putsOf } = await mode2(t, { fail: (key) => (key.endsWith("triton.whl.02.part") ? resetStream() : undefined) });
  await assert.rejects(files.place("run-twice", "agent-twice", launch), (error) => error instanceof ApiError && error.code === "upstream_failed" && /could not be copied into its folder on Archil.*Archil answered with an error/.test(error.message));
  assert.equal(putsOf("triton.whl.02.part"), 2, "two tries, no more");
  assert.deepEqual(inputs(), [], "nothing left");
});

test("a copy Archil refused with a 4xx is not tried again", async (t) => {
  t.mock.method(console, "error", () => {});
  const invalidPart = Object.assign(new Error("S3 CompleteMultipartUpload failed: 400 InvalidPart"), { status: 400, code: "InvalidPart" });
  const { files, launch, putsOf } = await mode2(t, { fail: (key) => (key.endsWith("triton.whl.02.part") ? invalidPart : undefined) });
  await assert.rejects(files.place("run-400", "agent-400", launch), (error) => error instanceof ApiError && error.code === "upstream_failed");
  assert.equal(putsOf("triton.whl.02.part"), 1, "one try");
});

test("a copy that failed just before the start's deadline is not tried again past it: the start is refused as late, with one try", async (t) => {
  t.mock.method(console, "error", () => {});
  const { files, launch, inputs, putsOf } = await mode2(t, { placeTimeoutMs: 1_000, fail: (key) => (key.endsWith("triton.whl.02.part") ? resetStream() : undefined) });
  await assert.rejects(files.place("run-late", "agent-late", launch), (error) => error instanceof ApiError && error.code === "upstream_failed" && /took longer than 1 s/.test(error.message));
  // The pause before a second try (2 s) outlasts the deadline: once it is over, nothing more is written.
  await new Promise((resolve) => setTimeout(resolve, 2_500));
  assert.equal(putsOf("triton.whl.02.part"), 1, "no try after the deadline");
  assert.deepEqual(inputs(), [], "nothing left");
});

test("a file waiting to be copied again is not, once another file has failed the copy: the start is refused then, not after the pause", async (t) => {
  t.mock.method(console, "error", () => {});
  const invalidPart = Object.assign(new Error("S3 CompleteMultipartUpload failed: 400 InvalidPart"), { status: 400, code: "InvalidPart" });
  const { files, launch, inputs, putsOf } = await mode2(t, {
    fail: async (key) => {
      if (key.endsWith("head-smoke3.tar")) return resetStream();
      if (key.endsWith("triton.whl.02.part")) return new Promise((resolve) => setTimeout(() => resolve(invalidPart), 300));
      return undefined;
    },
  });
  const at = Date.now();
  await assert.rejects(files.place("run-both", "agent-both", launch), (error) => error instanceof ApiError && error.code === "upstream_failed");
  assert.ok(Date.now() - at < 1_500, `refused when the other file failed, not after the 2 s pause (${Date.now() - at} ms)`);
  assert.equal(putsOf("head-smoke3.tar"), 1, "the waiting file is not written again");
  assert.deepEqual(inputs(), [], "nothing left");
});
