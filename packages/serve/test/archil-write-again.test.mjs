// A write to Archil that fails, at a run's start (uploads-archil.ts place: its files copied into its folder) or at an
// upload (/v2/files: the bytes and record on the uploads disk). Staging showed these fail together for about a minute
// after a few hundred MiB were written, each saying only "Archil answered with an error", and the log line under each
// said only "fetch failed": Archil never answered. Here:
// - the runner log line of a failed write carries all Archil answered (workspace/archil-again.ts archilAnswer): its
//   status, S3 code, request id and body, or for a call that got no answer the cause under undici's "fetch failed"
//   with its code; and how long the call ran;
// - a call Archil never answered says so ("Archil didn't answer ... (<code>)"), never "answered with an error", and one it
//   answered with an error carries the status ("Archil answered with an error (HTTP 503)");
// - a write that got no answer, or a 429 or 5xx, is made again on a backoff (archilAgain, againAfter): a start's copy
//   until its 45 s deadline, letting its copy slot go while it waits; an upload's write for UPLOAD_WRITE_BUDGET_MS. A 4xx
//   is never tried again.
// Over a loopback S3 server (real SDK, real HTTP) and the Archil fake: nothing leaves this process.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { saveArchilSettings } from "../dist/archil-settings.js";
import { ApiError } from "../dist/errors.js";
import { openSqliteStore } from "../dist/store/sqlite/store.js";
import { archilUploads } from "../dist/uploads-archil.js";
import { archilDisk, archilWorkspace, WorkspaceError } from "../dist/workspace/index.js";
import { ArchilDiskMissing } from "../dist/workspace/archil-disk.js";
import { againAfter, archilAgain, archilAnswer } from "../dist/workspace/archil-again.js";
import { archilControlFetch } from "./archil-control-fake.mjs";
import { FakeArchilDisk } from "./fixtures/archil-fake.mjs";

// Node 22's runner ends a test whose only wait is an unref'd timer (the SDK's retry pauses): hold the loop open.
const keepAlive = setInterval(() => {}, 1_000);
after(() => clearInterval(keepAlive));

const DISK = "dsk-0000000000000001";
/** A fake Archil account key: the fake control plane takes any. */
const FAKE_ARCHIL = "fake-test-key-archil-unit-01";

/** A loopback S3 endpoint and control plane for disk DISK, in memory, plain PUTs only. `fault(n)` decides the n-th PUT
 *  (from 1): "reset" drops its connection before any answer, an { status, body, headers } answers that, undefined
 *  stores it. */
async function s3(t, fault = () => undefined) {
  const objects = new Map();
  let puts = 0;
  const server = createServer((request, response) => {
    const url = new URL(request.url, "http://loopback");
    const chunks = [];
    request.on("data", (chunk) => chunks.push(chunk));
    request.on("end", () => {
      if (request.method === "GET" && url.pathname === `/api/disks/${DISK}`) {
        response.writeHead(200, { "content-type": "application/json" });
        return response.end(JSON.stringify({ success: true, data: { id: DISK, name: "dev", organization: "o", status: "ready", provider: "aws", region: "aws-us-east-1", createdAt: "2026-11-08T00:00:00Z" } }));
      }
      const key = url.pathname.slice(DISK.length + 2).split("/").map(decodeURIComponent).join("/");
      if (request.method !== "PUT") { response.writeHead(405); return response.end(); }
      const said = fault(++puts);
      if (said === "reset") return response.socket.destroy();
      if (said) { response.writeHead(said.status, { "content-type": "application/xml", ...said.headers }); return response.end(said.body); }
      objects.set(key, Buffer.concat(chunks));
      response.writeHead(200, { etag: '"one"' });
      response.end();
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => { server.closeAllConnections(); server.close(resolve); }));
  const base = `http://127.0.0.1:${server.address().port}`;
  const disk = archilDisk({ disk: DISK, region: "aws-us-east-1", key: async () => "loopback-dummy", baseUrl: base, s3BaseUrl: `${base}/` });
  return { disk, objects, puts: () => puts };
}

/** The runner log lines (the default sink: no run's tell) while `t` runs. */
function runnerLines(t) {
  const lines = [];
  t.mock.method(console, "error", (line) => lines.push(String(line)));
  return lines;
}

const invalidArgument = '<?xml version="1.0" encoding="UTF-8"?>\n<Error><Code>InvalidArgument</Code><Message>bad part</Message><RequestId>req-7</RequestId></Error>';

test("a write Archil refused logs all it answered on the runner log, under no run as an upload's: status, S3 code, request id and body", async (t) => {
  const lines = runnerLines(t);
  const { disk } = await s3(t, () => ({ status: 400, body: invalidArgument }));
  const ws = archilWorkspace(disk, "files");
  await assert.rejects(ws.write("f1/file.json", "{}"), (error) => error instanceof WorkspaceError && /: Archil answered with an error \(HTTP 400\)\. The server log has its answer\.$/.test(error.message));
  const line = lines.find((one) => one.includes("files: other:"));
  assert.ok(line, JSON.stringify(lines));
  assert.match(line, /run \(unknown\) files: other: write "f1\/file\.json": ArchilS3Error: S3 PutObject failed: 400 InvalidArgument/);
  assert.match(line, /\| status 400 \| code InvalidArgument \| request id req-7 \| body <\?xml .*<Code>InvalidArgument<\/Code>.* \| after \d+ ms$/);
});

test("a write that got no answer says Archil didn't answer, with the cause's code; its log line has the cause under undici's \"fetch failed\" and how long it ran; it is worth another try", async (t) => {
  const lines = runnerLines(t);
  // The SDK tries a PUT 4 times (3 retries): every one is reset.
  const { disk, puts } = await s3(t, () => "reset");
  const ws = archilWorkspace(disk, "runs/r1/work", { tell: { runId: "r1", log: (line) => lines.push(line) } });
  const error = await ws.write("inputs/head-smoke3.tar", Buffer.alloc(1024, 0x61)).then(() => undefined, (failure) => failure);
  assert.ok(error instanceof WorkspaceError, String(error));
  assert.match(error.message, /Archil didn't answer: the connection failed before any reply \((?:UND_ERR_|E)[A-Z_]+\)\. Try again in a minute\.$/);
  assert.doesNotMatch(error.message, /answered with an error/);
  assert.equal(puts(), 4, "the SDK's own tries");
  const line = lines.find((one) => one.startsWith("run r1 files: down:"));
  assert.ok(line, JSON.stringify(lines));
  assert.match(line, /write "inputs\/head-smoke3\.tar": TypeError: fetch failed \| after \d+ ms <- \w+: .* \| code [A-Z_]+/, "the cause under fetch failed, with its code, and how long it ran");
  assert.equal(archilAgain(error), true);
});

test("a write Archil answered with a 5xx every time says Archil answered with an error, with the status, never that it didn't answer", async (t) => {
  const lines = runnerLines(t);
  const { disk, puts } = await s3(t, () => ({ status: 503, body: "<Error><Code>ServiceUnavailable</Code><Message>try later</Message></Error>" }));
  const ws = archilWorkspace(disk, "runs/r1/work", { tell: { runId: "r1", log: (line) => lines.push(line) } });
  const error = await ws.write("inputs/head-smoke3.tar", Buffer.alloc(1024, 0x61)).then(() => undefined, (failure) => failure);
  assert.ok(error instanceof WorkspaceError, String(error));
  assert.match(error.message, /: Archil answered with an error \(HTTP 503\)\. Try again in a minute\. The server log has its answer\.$/);
  assert.doesNotMatch(error.message, /didn't answer|couldn't be reached/);
  assert.equal(puts(), 4, "the SDK's own tries");
  assert.ok(lines.some((one) => one.startsWith("run r1 files: down:") && one.includes("| status 503")), JSON.stringify(lines));
  assert.equal(archilAgain(error), true);
});

test("a call of serve's own that Archil answered with a Retry-After keeps it: logged, and the next try waits at least that long", async (t) => {
  // createObject is serve's own conditional PUT (not the SDK's), so its answer's headers are there to read.
  const slowDown = { status: 503, headers: { "retry-after": "7", "x-amz-request-id": "req-9" }, body: "<Error><Code>SlowDown</Code><Message>Please reduce your request rate.</Message></Error>" };
  const { disk } = await s3(t, () => slowDown);
  const error = await disk.createObject("files/f2/file.json", Buffer.from("{}")).then(() => undefined, (failure) => failure);
  assert.ok(error, "it failed");
  assert.match(archilAnswer(error), /S3CallError: S3 PutObject \(If-None-Match: \*\) failed: 503 SlowDown .*\| status 503 \| code SlowDown \| request id req-9 \| retry-after 7000 ms \| body <Error><Code>SlowDown/);
  assert.equal(againAfter(error, 1, { baseMs: 1_000, capMs: 8_000 }), 7_000);
});

test("archilAgain: no answer, a 429 or a 5xx is tried again; a 4xx, a held folder, a disk not there, a file not there, or a failure with no network sign is not", () => {
  const unavailable = (cause) => new WorkspaceError("UNAVAILABLE", "write \"x\": Archil answered with an error", { path: "x", cause });
  const status = (code, s3Code) => Object.assign(new Error(`S3 PutObject failed: ${code}`), { status: code, code: s3Code });
  const reset = Object.assign(new Error("Stream closed with error code NGHTTP2_ENHANCE_YOUR_CALM"), { code: "ERR_HTTP2_STREAM_ERROR" });
  assert.equal(archilAgain(unavailable(new TypeError("fetch failed", { cause: reset }))), true, "a reset stream");
  assert.equal(archilAgain(unavailable(new TypeError("fetch failed", { cause: Object.assign(new Error("other side closed"), { code: "UND_ERR_SOCKET" }) }))), true, "a closed socket");
  assert.equal(archilAgain(unavailable(Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" }))), true, "a reset connection");
  assert.equal(archilAgain(unavailable(status(503, "SlowDown"))), true, "503");
  assert.equal(archilAgain(unavailable(status(500, "InternalError"))), true, "500");
  assert.equal(archilAgain(unavailable(status(429, "TooManyRequests"))), true, "429");
  assert.equal(archilAgain(unavailable(status(400, "InvalidArgument"))), false, "400");
  assert.equal(archilAgain(unavailable(status(403, "AccessDenied"))), false, "403");
  assert.equal(archilAgain(unavailable(Object.assign(new Error("held"), { status: 409 }))), false, "a held folder (409)");
  assert.equal(archilAgain(unavailable(new ArchilDiskMissing(DISK, "aws-us-east-1", "404", { cause: status(404, "NoSuchKey") }))), false, "a disk not there");
  assert.equal(archilAgain(unavailable(new Error("boom"))), false, "no network sign");
  assert.equal(archilAgain(new WorkspaceError("NOT_FOUND", "\"x\" is not there", { path: "x" })), false, "not UNAVAILABLE");
  assert.deepEqual([1, 2, 3, 4, 5, 6].map((n) => againAfter(unavailable(status(503)), n, { baseMs: 1_000, capMs: 8_000 })), [1_000, 2_000, 4_000, 8_000, 8_000, 8_000], "doubling, capped");
  assert.equal(againAfter(unavailable(status(400)), 1, { baseMs: 1_000, capMs: 8_000 }), undefined);
  assert.equal(againAfter(unavailable(Object.assign(status(503, "SlowDown"), { retryAfterMs: 5_000 })), 1, { baseMs: 1_000, capMs: 8_000 }), 5_000, "a Retry-After longer than the pause is honoured");
  assert.equal(againAfter(unavailable(Object.assign(status(503, "SlowDown"), { retryAfterMs: 200 })), 2, { baseMs: 1_000, capMs: 8_000 }), 2_000, "a shorter one does not shorten it");
  assert.match(archilAnswer(unavailable(new TypeError("fetch failed", { cause: reset }))), /^TypeError: fetch failed <- Error: Stream closed with error code NGHTTP2_ENHANCE_YOUR_CALM \| code ERR_HTTP2_STREAM_ERROR$/, "serve's own words left out");
});

/** Mode 2's uploads over the Archil fake, each disk's putObject failing as `failing.fail(key, tries)` says, or as it
 *  resolves (`tries`: the puts of that key so far, this one counted), before it reaches the fake. */
async function mode2(t, { backoff = { baseMs: 50, capMs: 50 }, placeTimeoutMs, uploadWriteBudgetMs } = {}) {
  const dir = await mkdtemp(join(process.env.TMPDIR ?? tmpdir(), "archil-write-again-"));
  const store = await openSqliteStore({ dataDir: dir });
  t.after(async () => { await store.close(); await rm(dir, { recursive: true, force: true }); });
  await saveArchilSettings(store, { region: "aws-us-east-1", s3Url: "https://s3.green.us-east-1.aws.prod.archil.com" });
  const disks = new Map();
  const puts = new Map();
  const reads = new Map();
  const failing = { fail: () => undefined };
  const wrap = (disk) => new Proxy(disk, {
    get(target, name) {
      const value = Reflect.get(target, name, target);
      // Each read of an upload's bytes (the copy's read of its file), counted by key.
      if (typeof name === "string" && name.startsWith("getRange") && typeof value === "function") return (key, ...rest) => {
        if (key.endsWith("/bytes")) reads.set(key, (reads.get(key) ?? 0) + 1);
        return value.call(target, key, ...rest);
      };
      if (name === "putObject") return async (key, body) => {
        const tries = (puts.get(key) ?? 0) + 1;
        puts.set(key, tries);
        const failure = await failing.fail(key, tries);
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
  const files = archilUploads({ store, sealKey: undefined, env: { ARCHIL_API_KEY: FAKE_ARCHIL }, control: { baseUrl: control.baseUrl, fetch: control.fetch, makeDisk: ({ disk }) => diskOf(disk) }, backoff, ...(placeTimeoutMs ? { placeTimeoutMs } : {}), ...(uploadWriteBudgetMs ? { uploadWriteBudgetMs } : {}) });
  const uploads = await files.here(true);
  const send = async (name) => (await (await uploads.take(new URLSearchParams({ path: name }), "application/octet-stream", [Buffer.from(name)])).commit()).file.file_id;
  const ids = [await send("head-smoke3.tar"), await send("wheels/triton.whl.02.part")];
  const launch = (fileIds = ids) => ({ input: { content: "x" }, title: "x", place: { mode: "runner" }, files: fileIds });
  const inputs = (run) => [...disks.values()].flatMap((disk) => [...disk.files.keys()]).filter((key) => key.includes(`/runs/${run}/work/inputs/`)).sort();
  const putsOf = (suffix) => [...puts].filter(([key]) => key.endsWith(suffix)).reduce((sum, [, n]) => sum + n, 0);
  const readsOf = (id) => [...reads].filter(([key]) => key.endsWith(`${id}/bytes`)).reduce((sum, [, n]) => sum + n, 0);
  return { files, uploads, failing, launch, inputs, putsOf, readsOf, ids };
}

const resetStream = () => new TypeError("fetch failed", { cause: Object.assign(new Error("Stream closed with error code NGHTTP2_ENHANCE_YOUR_CALM"), { code: "ERR_HTTP2_STREAM_ERROR" }) });
const invalidPart = () => Object.assign(new Error("S3 CompleteMultipartUpload failed: 400 InvalidPart"), { status: 400, code: "InvalidPart" });

test("a start whose file copy got no answer 3 times copies it again on the backoff and starts", async (t) => {
  runnerLines(t);
  const { files, failing, launch, inputs, putsOf, readsOf, ids } = await mode2(t);
  failing.fail = (key, tries) => (key.includes("/inputs/") && key.endsWith("triton.whl.02.part") && tries <= 3 ? resetStream() : undefined);
  const placed = await files.place("run-again", "agent-again", launch());
  assert.equal(placed.launch.filesPlaced, true, "the start goes on");
  assert.deepEqual(inputs("run-again").map((key) => key.split("/work/")[1]), ["inputs/head-smoke3.tar", "inputs/wheels/triton.whl.02.part"]);
  assert.equal(putsOf("inputs/wheels/triton.whl.02.part"), 4, "3 failed tries and the one that landed");
  assert.equal(putsOf("inputs/head-smoke3.tar"), 1);
  assert.equal(readsOf(ids[1]), 4, "its bytes read again for each try, none held while it waited");
});

test("a copy waiting for its next try holds no copy slot: another start's copy goes on meanwhile", async (t) => {
  runnerLines(t);
  const { files, failing, launch, inputs, ids } = await mode2(t, { backoff: { baseMs: 150, capMs: 150 } });
  // Both slots' files (PLACE_CONCURRENCY 2) of run A fail their first 4 tries: about 600 ms of waits each.
  failing.fail = (key, tries) => (key.includes("/runs/run-a/") && tries <= 4 ? resetStream() : undefined);
  let aDone = false;
  const a = files.place("run-a", "agent-a", launch()).then((placed) => { aDone = true; return placed; });
  await new Promise((resolve) => setTimeout(resolve, 50));
  await files.place("run-b", "agent-b", launch([ids[0]]));
  assert.equal(aDone, false, "run B placed while run A's files were still waiting");
  assert.equal(inputs("run-b").length, 1);
  assert.equal((await a).launch.filesPlaced, true, "and run A then starts");
});

test("a copy Archil refused with a 4xx is not tried again", async (t) => {
  runnerLines(t);
  const { files, failing, launch, putsOf } = await mode2(t);
  failing.fail = (key) => (key.includes("/inputs/") && key.endsWith("triton.whl.02.part") ? invalidPart() : undefined);
  await assert.rejects(files.place("run-400", "agent-400", launch()), (error) => error instanceof ApiError && error.code === "upstream_failed" && /Archil answered with an error \(HTTP 400\)/.test(error.message));
  assert.equal(putsOf("inputs/wheels/triton.whl.02.part"), 1, "one try");
});

test("a copy whose next try would start past the deadline refuses the start then, saying Archil didn't answer and how, not as late", async (t) => {
  runnerLines(t);
  const { files, failing, launch, inputs, putsOf } = await mode2(t, { placeTimeoutMs: 2_000, backoff: { baseMs: 5_000, capMs: 5_000 } });
  failing.fail = (key) => (key.includes("/inputs/") && key.endsWith("triton.whl.02.part") ? resetStream() : undefined);
  const at = Date.now();
  await assert.rejects(files.place("run-late", "agent-late", launch()), (error) => error instanceof ApiError && error.code === "upstream_failed" && /Archil didn't answer: the connection failed before any reply \(ERR_HTTP2_STREAM_ERROR\)/.test(error.message) && !/took longer/.test(error.message));
  assert.ok(Date.now() - at < 1_500, `refused at once (${Date.now() - at} ms)`);
  assert.equal(putsOf("inputs/wheels/triton.whl.02.part"), 1, "no try that could not finish in time");
  assert.deepEqual(inputs("run-late"), [], "nothing left");
});

test("a file waiting for its next try stops once another file has failed the copy: the start is refused then, not after the wait", async (t) => {
  runnerLines(t);
  const { files, failing, launch, inputs, putsOf } = await mode2(t, { backoff: { baseMs: 3_000, capMs: 3_000 } });
  failing.fail = (key) => {
    if (!key.includes("/inputs/")) return undefined;
    if (key.endsWith("head-smoke3.tar")) return resetStream();
    if (key.endsWith("triton.whl.02.part")) return new Promise((resolve) => setTimeout(() => resolve(invalidPart()), 300));
    return undefined;
  };
  const at = Date.now();
  await assert.rejects(files.place("run-both", "agent-both", launch()), (error) => error instanceof ApiError && error.code === "upstream_failed");
  assert.ok(Date.now() - at < 1_500, `refused when the other file failed (${Date.now() - at} ms)`);
  assert.equal(putsOf("inputs/head-smoke3.tar"), 1, "the waiting file is not written again");
  assert.deepEqual(inputs("run-both"), [], "nothing left");
});

test("an upload whose bytes got no answer twice is written again on the backoff and is ready; a 4xx is not tried again; no answer past the budget fails the upload saying Archil didn't answer, with the cause's code", async (t) => {
  runnerLines(t);
  const { uploads, failing, putsOf } = await mode2(t, { backoff: { baseMs: 100, capMs: 100 }, uploadWriteBudgetMs: 450 });
  // Sent in one call (POST /v2/files with the body): its bytes, then its record.
  failing.fail = (key, tries) => (key.endsWith("/bytes") && tries <= 2 ? resetStream() : undefined);
  const id = (await (await uploads.take(new URLSearchParams({ path: "big.bin" }), "application/octet-stream", [Buffer.from("bytes")])).commit()).file.file_id;
  assert.equal(putsOf(`${id}/bytes`), 3, "2 failed tries and the one that landed");
  assert.equal((await uploads.get(id)).status, "ready");
  // Reserved, then its bytes sent (PUT /v2/files/{id}): the ready record's write refused with a 400.
  const { file } = await uploads.reserve({ path: "r.bin", size_bytes: 5 });
  failing.fail = (key) => (key.endsWith(`${file.file_id}/file.json`) ? invalidPart() : undefined);
  await assert.rejects(uploads.receive(file.file_id, [Buffer.from("abcde")]));
  assert.equal(putsOf(`${file.file_id}/file.json`), 2, "the reservation's record, then one try of the ready one");
  // Every try reset: given up once the next would start past the 450 ms budget (tries at about 0, 100, 200, 300 ms).
  const before = putsOf("/bytes");
  failing.fail = (key) => (key.endsWith("/bytes") ? resetStream() : undefined);
  const at = Date.now();
  await assert.rejects((await uploads.take(new URLSearchParams({ path: "never.bin" }), "application/octet-stream", [Buffer.from("x")])).commit(), (error) => error instanceof WorkspaceError && /Archil didn't answer: the connection failed before any reply \(ERR_HTTP2_STREAM_ERROR\)/.test(error.message));
  assert.ok(Date.now() - at < 1_000, `within its budget (${Date.now() - at} ms)`);
  assert.ok(putsOf("/bytes") - before >= 3, `tried again within the budget (${putsOf("/bytes") - before})`);
});
