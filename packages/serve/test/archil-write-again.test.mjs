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
//   until its deadline, letting its copy slot go while it waits; an upload's write for UPLOAD_WRITE_BUDGET_MS. A 4xx
//   is never tried again. Its pauses double and are jittered (each its lower half and a random part of the rest);
// - a start's copy that failed until its deadline names the file and its tries, never "Try again in a minute";
// - a refused start's removal of its folder is tried again on the same backoff, never past its budget nor wider than
//   its own folder, and a folder it still can't remove is logged ("files: left:") with its disk and key, the account
//   key redacted there and on each try's line. A start refused at its deadline tries its removal once: its run id is
//   let go with the refusal, so a later start of that id may have placed its own files there.
// - a start's failed read of an upload's bytes, or failed write of its marks, is said under its run, the account key
//   redacted;
// - a start refused after its files (and a source project's project) were placed is answered only once their removal
//   has ended (runs-over-store.ts withHeldFiles).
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
import * as placing from "../dist/uploads-archil.js";
import { withHeldFiles } from "../dist/runs-over-store.js";

const { archilUploads } = placing;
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

test("a key Archil's error body echoes across the cut at 300 characters is redacted before the cut: no 8 characters of it reach the runner log", async (t) => {
  const lines = [];
  const key = "kXq7Lr2Vw9Zt4Mn8Pb3Hj6Fd1Gs5Ac0Ye";
  // "body " follows the other parts, but the body itself is cut at its own 300th character: start the key 10 before it.
  const body = `<Error><Code>InvalidArgument</Code><Message>${"m".repeat(300 - "<Error><Code>InvalidArgument</Code><Message>".length - 10)}${key} was refused</Message></Error>`;
  const { disk } = await s3(t, () => ({ status: 400, body }));
  const ws = archilWorkspace(disk, "runs/r1/work", { tell: { runId: "r1", log: (line) => lines.push(line), secrets: [key] } });
  await assert.rejects(ws.write("inputs/a.bin", Buffer.alloc(16, 0x61)));
  const line = lines.find((one) => one.startsWith("run r1 files:"));
  assert.ok(line, JSON.stringify(lines));
  for (let at = 0; at + 8 <= key.length; at++) assert.ok(!line.includes(key.slice(at, at + 8)), `"${key.slice(at, at + 8)}" (key characters ${at}-${at + 8}) reached the runner log: ${line}`);
  assert.match(line, /\| body <Error><Code>InvalidArgument/, "the body is still in the line");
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
 *  resolves (`tries`: the puts of that key so far, this one counted), before it reaches the fake; each deleteObject and
 *  deleteObjects as `failing.remove(keys, tries)` says (`tries`: the deletes so far). Each put's time is kept by key. */
async function mode2(t, { backoff = { baseMs: 50, capMs: 50 }, placeTimeoutMs, uploadWriteBudgetMs, undoBudgetMs } = {}) {
  const dir = await mkdtemp(join(process.env.TMPDIR ?? tmpdir(), "archil-write-again-"));
  const store = await openSqliteStore({ dataDir: dir });
  t.after(async () => { await store.close(); await rm(dir, { recursive: true, force: true }); });
  await saveArchilSettings(store, { region: "aws-us-east-1", s3Url: "https://s3.green.us-east-1.aws.prod.archil.com" });
  const disks = new Map();
  const puts = new Map();
  const reads = new Map();
  const putTimes = new Map();
  let deletes = 0;
  const failing = { fail: () => undefined, remove: () => undefined };
  const wrap = (disk) => new Proxy(disk, {
    get(target, name) {
      const value = Reflect.get(target, name, target);
      // Each read of an upload's bytes (the copy's read of its file), counted by key.
      if (typeof name === "string" && name.startsWith("getRange") && typeof value === "function") return (key, ...rest) => {
        if (key.endsWith("/bytes")) reads.set(key, (reads.get(key) ?? 0) + 1);
        return Promise.resolve(failing.read?.(key)).then((failure) => { if (failure) throw failure; return value.call(target, key, ...rest); });
      };
      if (name === "deleteObject" || name === "deleteObjects") return async (keys) => {
        const failure = await failing.remove([keys].flat(), ++deletes);
        if (failure) throw failure;
        return value.call(target, keys);
      };
      if (name === "putObject") return async (key, body) => {
        const tries = (puts.get(key) ?? 0) + 1;
        puts.set(key, tries);
        putTimes.set(key, [...(putTimes.get(key) ?? []), performance.now()]);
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
  const files = archilUploads({ store, sealKey: undefined, env: { ARCHIL_API_KEY: FAKE_ARCHIL }, control: { baseUrl: control.baseUrl, fetch: control.fetch, makeDisk: ({ disk }) => diskOf(disk) }, backoff, ...(placeTimeoutMs ? { placeTimeoutMs } : {}), ...(uploadWriteBudgetMs ? { uploadWriteBudgetMs } : {}), ...(undoBudgetMs ? { undoBudgetMs } : {}) });
  const uploads = await files.here(true);
  const send = async (name) => (await (await uploads.take(new URLSearchParams({ path: name }), "application/octet-stream", [Buffer.from(name)])).commit()).file.file_id;
  const ids = [await send("head-smoke3.tar"), await send("wheels/triton.whl.02.part")];
  const launch = (fileIds = ids) => ({ input: { content: "x" }, title: "x", place: { mode: "runner" }, files: fileIds });
  const inputs = (run) => [...disks.values()].flatMap((disk) => [...disk.files.keys()]).filter((key) => key.includes(`/runs/${run}/work/inputs/`)).sort();
  const putsOf = (suffix) => [...puts].filter(([key]) => key.endsWith(suffix)).reduce((sum, [, n]) => sum + n, 0);
  const readsOf = (id) => [...reads].filter(([key]) => key.endsWith(`${id}/bytes`)).reduce((sum, [, n]) => sum + n, 0);
  const putTimesOf = (suffix) => [...putTimes].filter(([key]) => key.endsWith(suffix)).flatMap(([, times]) => times);
  return { files, uploads, failing, launch, inputs, putsOf, readsOf, ids, putTimesOf, deletes: () => deletes };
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
  const { files, uploads, failing, launch, inputs } = await mode2(t, { backoff: { baseMs: 150, capMs: 150 } });
  // Large files, which alone have no slot to spare: small ones would pass a held slot by.
  const large = async (name) => (await (await uploads.take(new URLSearchParams({ path: name }), "application/octet-stream", [Buffer.alloc(placing.PLACE_LARGE_OVER_BYTES + 1)])).commit()).file.file_id;
  const ofA = [await large("a.bin"), await large("b.bin")];
  const ofB = await large("c.bin");
  // Both large slots' files (PLACE_LARGE_COPIES_MAX 2) of run A fail their first 4 tries: about 600 ms of waits each.
  failing.fail = (key, tries) => (key.includes("/runs/run-a/") && tries <= 4 ? resetStream() : undefined);
  let aDone = false;
  const a = files.place("run-a", "agent-a", launch(ofA)).then((placed) => { aDone = true; return placed; });
  await new Promise((resolve) => setTimeout(resolve, 50));
  await files.place("run-b", "agent-b", launch([ofB]));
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

test("a copy whose next try would start past the deadline refuses the start then, saying how many tries it had", async (t) => {
  runnerLines(t);
  const { files, failing, launch, inputs, putsOf } = await mode2(t, { placeTimeoutMs: 2_000, backoff: { baseMs: 5_000, capMs: 5_000 } });
  failing.fail = (key) => (key.includes("/inputs/") && key.endsWith("triton.whl.02.part") ? resetStream() : undefined);
  const at = Date.now();
  await assert.rejects(files.place("run-late", "agent-late", launch()), (error) => error instanceof ApiError && error.code === "upstream_failed" && /^The run was not started: one of its 2 files \(40 bytes\) could not be copied after 1 try in the time a start has\. Start it again in a minute\.$/.test(error.message));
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

test("againAfter with a jitter: each pause is its step's lower half and a random part of the rest, so the pauses still grow until the cap; ARCHIL_BACKOFF has one", () => {
  const calm = new WorkspaceError("UNAVAILABLE", "write \"x\": Archil didn't answer", { path: "x", cause: resetStream() });
  const backoff = (draw) => ({ baseMs: 1_000, capMs: 16_000, jitter: () => draw });
  assert.deepEqual([1, 2, 3, 4, 5, 6].map((n) => againAfter(calm, n, backoff(0))), [500, 1_000, 2_000, 4_000, 8_000, 8_000], "the least draw: half of each step");
  assert.deepEqual([1, 2, 3, 4, 5, 6].map((n) => againAfter(calm, n, backoff(0.999_999))), [1_000, 2_000, 4_000, 8_000, 16_000, 16_000], "the most: the whole step");
  for (let round = 0; round < 50; round++) {
    const pauses = [1, 2, 3, 4, 5].map((n) => againAfter(calm, n, { baseMs: 1_000, capMs: 16_000, jitter: Math.random }));
    for (let i = 1; i < pauses.length; i++) assert.ok(pauses[i] >= pauses[i - 1], `growing: ${pauses}`);
  }
  assert.equal(typeof placing.ARCHIL_BACKOFF.jitter, "function", "a start's copy and an upload's write are jittered");
});

test("a start whose file copy the gateway reset with ENHANCE_YOUR_CALM 4 times copies it on the 5th, after pauses that grow and are jittered", async (t) => {
  runnerLines(t);
  // The least draw: each pause is half its step (100, 200, 400, 800 ms of steps 200, 400, 800, 1600).
  const { files, failing, launch, inputs, putTimesOf } = await mode2(t, { backoff: { baseMs: 200, capMs: 4_000, jitter: () => 0 } });
  failing.fail = (key, tries) => (key.includes("/inputs/") && key.endsWith("triton.whl.02.part") && tries <= 4 ? resetStream() : undefined);
  const placed = await files.place("run-calm", "agent-calm", launch());
  assert.equal(placed.launch.filesPlaced, true, "the start goes on");
  assert.deepEqual(inputs("run-calm").map((key) => key.split("/work/")[1]), ["inputs/head-smoke3.tar", "inputs/wheels/triton.whl.02.part"]);
  const times = putTimesOf("inputs/wheels/triton.whl.02.part");
  assert.equal(times.length, 5, "4 reset, then the one that landed");
  const gaps = times.slice(1).map((at, i) => at - times[i]);
  const steps = [200, 400, 800, 1_600];
  gaps.forEach((gap, i) => {
    assert.ok(gap >= steps[i] / 2 - 5, `gap ${i + 1} waited at least half its step: ${gaps.map(Math.round)}`);
    assert.ok(gap < steps[i], `gap ${i + 1} was jittered below its whole step: ${gaps.map(Math.round)}`);
  });
  for (let i = 1; i < gaps.length; i++) assert.ok(gaps[i] > gaps[i - 1], `the gaps grow: ${gaps.map(Math.round)}`);
});

test("a start whose file copy the gateway reset on every try is refused by its deadline, saying its files' number and size and the tries, never a file's name", async (t) => {
  runnerLines(t);
  // Tries at about 0, 110, 330 and 770 ms; the next would start at 1,650. So the last ends well before the deadline: one
  // still out at the deadline is refused in the other words, "took longer than".
  const { files, failing, launch, inputs, putsOf } = await mode2(t, { placeTimeoutMs: 1_500, backoff: { baseMs: 110, capMs: 5_000 } });
  failing.fail = (key) => (key.includes("/inputs/") && key.endsWith("triton.whl.02.part") ? resetStream() : undefined);
  const at = Date.now();
  const error = await files.place("run-never", "agent-never", launch()).then(() => undefined, (failure) => failure);
  const took = Date.now() - at;
  assert.ok(error instanceof ApiError && error.code === "upstream_failed", String(error));
  assert.match(error.message, /^The run was not started: one of its 2 files \(40 bytes\) could not be copied after \d+ tries in the time a start has\. Start it again in a minute\.$/);
  const tries = Number(/after (\d+) tries/.exec(error.message)[1]);
  assert.equal(tries, putsOf("inputs/wheels/triton.whl.02.part"), "the tries said are the tries made");
  assert.ok(tries >= 3, `tried again within the deadline (${tries})`);
  assert.ok(took < 1_500 + 500, `bounded by the deadline (${took} ms)`);
  assert.deepEqual(inputs("run-never"), [], "nothing left");
});

test("a refused start's removal of its folder the gateway reset twice is tried again on the backoff, and the folder is gone", async (t) => {
  runnerLines(t);
  const { files, failing, launch, inputs, deletes } = await mode2(t, { backoff: { baseMs: 50, capMs: 50, jitter: Math.random } });
  failing.fail = (key) => (key.includes("/inputs/") && key.endsWith("triton.whl.02.part") ? invalidPart() : undefined);
  failing.remove = (keys, tries) => (keys.some((key) => key.includes("/runs/run-undo")) && tries <= 2 ? resetStream() : undefined);
  await assert.rejects(files.place("run-undo", "agent-undo", launch()), (error) => error instanceof ApiError && error.code === "upstream_failed");
  assert.ok(deletes() >= 3, `the removal tried again (${deletes()} deletes)`);
  assert.deepEqual(inputs("run-undo"), [], "the run's copied file is gone");
});

test("a refused start's folder that still can't be removed once its removal's budget is spent is logged with its disk and key, for a later sweep", async (t) => {
  const lines = runnerLines(t);
  const { files, failing, launch, inputs } = await mode2(t, { backoff: { baseMs: 50, capMs: 50, jitter: Math.random }, undoBudgetMs: 300 });
  failing.fail = (key) => (key.includes("/inputs/") && key.endsWith("triton.whl.02.part") ? invalidPart() : undefined);
  failing.remove = (keys) => (keys.some((key) => key.includes("/runs/run-left")) ? resetStream() : undefined);
  const at = Date.now();
  await assert.rejects(files.place("run-left", "agent-left", launch()), (error) => error instanceof ApiError && error.code === "upstream_failed" && /HTTP 400/.test(error.message));
  assert.ok(Date.now() - at < 300 + 1_000, `the removal is bounded by its budget (${Date.now() - at} ms)`);
  assert.notDeepEqual(inputs("run-left"), [], "the folder is still there");
  const left = lines.find((line) => line.includes("run run-left files: left:"));
  assert.ok(left, JSON.stringify(lines));
  assert.match(left, /run run-left files: left: the run's folder agents\/[^ ]+\/runs\/run-left on Archil disk [^ ]+ was not removed after its start was refused: .*ENHANCE_YOUR_CALM/);
});

test("a refused start's retried removal leaves sibling runs of its agent, one whose id has it as a prefix among them", async (t) => {
  runnerLines(t);
  const { files, failing, launch, inputs, deletes } = await mode2(t, { backoff: { baseMs: 50, capMs: 50, jitter: Math.random } });
  assert.equal((await files.place("abcd", "agent-prefix", launch())).launch.filesPlaced, true);
  assert.equal((await files.place("ab-x", "agent-prefix", launch())).launch.filesPlaced, true);
  failing.fail = (key) => (key.includes("/runs/abc/") && key.endsWith("triton.whl.02.part") ? invalidPart() : undefined);
  const before = deletes();
  failing.remove = (keys, tries) => (tries - before <= 2 ? resetStream() : undefined);
  await assert.rejects(files.place("abc", "agent-prefix", launch()), (error) => error instanceof ApiError && error.code === "upstream_failed");
  assert.ok(deletes() - before >= 3, `the removal was tried again (${deletes() - before})`);
  assert.deepEqual(inputs("abc"), [], "the refused run's folder is gone");
  assert.equal(inputs("abcd").length, 2, `the run whose id has the refused one as a prefix keeps its files: ${inputs("abcd")}`);
  assert.equal(inputs("ab-x").length, 2, "a sibling run keeps its files");
});

test("a removal that fails on every try ends within its budget, whatever the pauses", async (t) => {
  runnerLines(t);
  const { files, failing, launch } = await mode2(t, { backoff: { baseMs: 50, capMs: 50, jitter: Math.random }, undoBudgetMs: 300 });
  failing.fail = (key) => (key.includes("/inputs/") && key.endsWith("triton.whl.02.part") ? invalidPart() : undefined);
  failing.remove = () => resetStream();
  const outcome = await Promise.race([
    files.place("run-bound", "agent-bound", launch()).then(() => "placed", (error) => (error instanceof ApiError ? "refused" : String(error))),
    new Promise((resolve) => setTimeout(() => resolve("still removing after 3 s"), 3_000)),
  ]);
  assert.equal(outcome, "refused", "the refusal answers once the removal's budget is spent");
});

test("the files: left line names the folder and never the account key, even when Archil's answer carries it", async (t) => {
  const lines = runnerLines(t);
  const { files, failing, launch } = await mode2(t, { backoff: { baseMs: 50, capMs: 50 }, undoBudgetMs: 200 });
  failing.fail = (key) => (key.includes("/inputs/") && key.endsWith("triton.whl.02.part") ? invalidPart() : undefined);
  failing.remove = () => new TypeError("fetch failed", { cause: Object.assign(new Error(`Stream closed with error code NGHTTP2_ENHANCE_YOUR_CALM for a call made with ${FAKE_ARCHIL}`), { code: "ERR_HTTP2_STREAM_ERROR" }) });
  await assert.rejects(files.place("run-key", "agent-key", launch()), (error) => error instanceof ApiError && !error.message.includes(FAKE_ARCHIL));
  const left = lines.find((line) => line.includes("run run-key files: left:"));
  assert.ok(left, JSON.stringify(lines));
  assert.match(left, /agents\/agent-key-[0-9a-f]{16}\/runs\/run-key on Archil disk /);
  assert.ok(!left.includes(FAKE_ARCHIL), `the left line does not carry the key: ${left}`);
  assert.match(left, /\[redacted\]/);
});

test("a start whose copy gave up at its deadline is refused, never placed, and its folder is gone", async (t) => {
  runnerLines(t);
  // Tries at about 0, 60, 180 and 420 ms; the next would start at 900, past the deadline.
  const { files, failing, launch, inputs } = await mode2(t, { placeTimeoutMs: 800, backoff: { baseMs: 60, capMs: 5_000 } });
  failing.fail = (key) => (key.includes("/inputs/") && key.endsWith("triton.whl.02.part") ? resetStream() : undefined);
  const outcome = await files.place("run-give", "agent-give", launch()).then((placed) => placed, (error) => error);
  assert.ok(outcome instanceof ApiError && outcome.code === "upstream_failed", `refused, not placed: ${JSON.stringify(outcome?.launch ?? String(outcome))}`);
  assert.match(outcome.message, /could not be copied after \d+ tries/);
  assert.deepEqual(inputs("run-give"), []);
});

test("a start refused at its deadline whose one removal failed leaves the files a later start of the same run id placed", async (t) => {
  runnerLines(t);
  const { files, failing, launch, inputs } = await mode2(t, { placeTimeoutMs: 400, backoff: { baseMs: 300, capMs: 300 } });
  let release;
  const held = new Promise((resolve) => { release = resolve; });
  failing.fail = (key, tries) => (key.includes("/runs/run-race/") && key.endsWith("triton.whl.02.part") && tries === 1 ? held.then(() => invalidPart()) : undefined);
  let removals = 0;
  failing.remove = (keys) => (keys.some((key) => key.includes("/runs/run-race/")) && ++removals === 1 ? resetStream() : undefined);
  await assert.rejects(files.place("run-race", "agent-race", launch()), (error) => error instanceof ApiError && /took longer than/.test(error.message));
  const second = await files.place("run-race", "agent-race", launch());
  assert.equal(second.launch.filesPlaced, true, "the second start of the id is placed");
  const placedKeys = inputs("run-race");
  assert.ok(placedKeys.some((key) => key.endsWith("inputs/head-smoke3.tar")) && placedKeys.some((key) => key.endsWith("inputs/wheels/triton.whl.02.part")), `its files are there: ${placedKeys}`);
  release();
  await new Promise((resolve) => setTimeout(resolve, 1_500));
  assert.deepEqual(inputs("run-race"), placedKeys, `the first start's late removal left the second start's files (removals: ${removals})`);
});

// The budget bounds when a try starts: a try already running is waited for, so the start's run id is let go only once
// no removal of its folder is in flight.
test("a refused start answers once its removal's last try has ended, never while it is still removing", async (t) => {
  runnerLines(t);
  const { files, failing, launch } = await mode2(t, { backoff: { baseMs: 50, capMs: 50 }, undoBudgetMs: 300 });
  failing.fail = (key) => (key.includes("/inputs/") && key.endsWith("triton.whl.02.part") ? invalidPart() : undefined);
  failing.remove = () => new Promise((resolve) => setTimeout(() => resolve(resetStream()), 1_500));
  const at = Date.now();
  await assert.rejects(files.place("run-slow", "agent-slow", launch()));
  const took = Date.now() - at;
  assert.ok(took >= 1_500 && took < 1_500 + 1_000, `answered after the one try that started inside the budget ended (${took} ms)`);
});

test("no runner line of a refused start's removal tries carries the account key", async (t) => {
  const lines = runnerLines(t);
  const { files, failing, launch } = await mode2(t, { backoff: { baseMs: 50, capMs: 50 }, undoBudgetMs: 200 });
  failing.fail = (key) => (key.includes("/inputs/") && key.endsWith("triton.whl.02.part") ? invalidPart() : undefined);
  failing.remove = () => new TypeError("fetch failed", { cause: Object.assign(new Error(`Stream closed with error code NGHTTP2_ENHANCE_YOUR_CALM for a call made with ${FAKE_ARCHIL}`), { code: "ERR_HTTP2_STREAM_ERROR" }) });
  await assert.rejects(files.place("run-key2", "agent-key2", launch()));
  const carrying = lines.filter((line) => line.includes(FAKE_ARCHIL));
  assert.deepEqual(carrying, [], `${carrying.length} lines carry the key`);
});

/** A reset stream whose words carry the account key, as an SDK error that quotes its request could. */
const keyed = () => new TypeError("fetch failed", { cause: Object.assign(new Error(`Stream closed with error code NGHTTP2_ENHANCE_YOUR_CALM for a call made with ${FAKE_ARCHIL}`), { code: "ERR_HTTP2_STREAM_ERROR" }) });

test("no runner line of a start whose copy's reads of its uploads failed on every try carries the account key", async (t) => {
  const lines = runnerLines(t);
  const { files, failing, launch } = await mode2(t, { placeTimeoutMs: 600, backoff: { baseMs: 50, capMs: 100 } });
  failing.read = (key) => (key.endsWith("/bytes") ? keyed() : undefined);
  await assert.rejects(files.place("run-rd", "agent-rd", launch()));
  assert.deepEqual(lines.filter((line) => line.includes("run (unknown)")), [], "each line is said under the run");
  const carrying = lines.filter((line) => line.includes(FAKE_ARCHIL));
  assert.deepEqual(carrying, [], `${carrying.length} of ${lines.length} lines carry the key: ${JSON.stringify(lines).slice(0, 600)}`);
});

test("no runner line of a start whose marks failed to write carries the account key", async (t) => {
  const lines = runnerLines(t);
  const { files, failing, launch } = await mode2(t, { backoff: { baseMs: 50, capMs: 50 } });
  failing.fail = (key) => (!key.includes("/work/") && key.includes("run-mk") ? keyed() : undefined);
  await assert.rejects(files.place("run-mk", "agent-mk", launch()));
  assert.deepEqual(lines.filter((line) => line.includes("run (unknown)")), [], "each line is said under the run");
  const carrying = lines.filter((line) => line.includes(FAKE_ARCHIL));
  assert.deepEqual(carrying, [], `${carrying.length} of ${lines.length} lines carry the key: ${JSON.stringify(lines).slice(0, 600)}`);
});

test("no runner line of a start whose copy's writes were reset on every try carries the account key", async (t) => {
  const lines = runnerLines(t);
  const { files, failing, launch } = await mode2(t, { placeTimeoutMs: 600, backoff: { baseMs: 50, capMs: 100 } });
  failing.fail = (key) => (key.includes("/work/inputs/") && key.endsWith("triton.whl.02.part") ? keyed() : undefined);
  await assert.rejects(files.place("run-cp", "agent-cp", launch()));
  assert.ok(lines.some((line) => line.includes("run run-cp files:") && line.includes("[redacted]")), `the copy's tries are said under the run: ${JSON.stringify(lines).slice(0, 400)}`);
  const carrying = lines.filter((line) => line.includes(FAKE_ARCHIL));
  assert.deepEqual(carrying, [], `${carrying.length} of ${lines.length} lines carry the key`);
});

/** A placing's removal that ends 300 ms after it is asked for, setting `state[name]` then. */
const slowUndo = (state, name) => () => new Promise((resolve) => setTimeout(() => { state[name] = true; resolve(); }, 300));
const placedFiles = (state) => ({ place: async (runId, agentId, launch) => ({ launch: { ...launch, filesPlaced: true }, undo: slowUndo(state, "files") }), hold: async () => {}, release: async () => {} });

test("a start whose run write failed after its files were placed ends only once their removal has ended", async () => {
  const state = {};
  await assert.rejects(withHeldFiles({ runs: {} }, { files: placedFiles(state) }, "run-w", "agent-w", { id: "rev-w", kind: "agent", body: {} }, { files: ["f1"] }, async () => { throw new Error("write failed"); }), /write failed/);
  assert.equal(state.files, true, "the removal ended before the start's failure was answered (and its run id let go)");
});

test("a start whose write answered another run's row ends only once its own placing's removal has ended", async () => {
  const state = {};
  const row = await withHeldFiles({ runs: {} }, { files: placedFiles(state) }, "run-w2", "agent-w", { id: "rev-w", kind: "agent", body: {} }, { files: ["f1"] }, async () => ({ id: "another-run" }));
  assert.equal(row.id, "another-run");
  assert.equal(state.files, true);
});

test("a source project's start whose write answered another run's row ends only once its project's and files' removals have ended", async () => {
  const hex = (c) => c.repeat(64);
  const sourceSync = { id: hex("a"), snapshot: hex("b"), project: hex("c"), configuration: hex("d") };
  const revision = { id: "rev-p", kind: "agent", body: { sourceSync } };
  const state = {};
  const project = {
    place: async ({ launch }) => ({ launch: { ...launch, sourceProject: { version: 1, sourceId: sourceSync.id, baselineRevision: revision.id, digest: sourceSync.project, receipt: hex("e") } }, undo: slowUndo(state, "project") }),
  };
  const row = await withHeldFiles({ runs: {} }, { files: placedFiles(state), project }, "run-p", "agent-p", revision, { files: ["f1"] }, async () => ({ id: "another-run" }));
  assert.equal(row.id, "another-run");
  assert.deepEqual(state, { files: true, project: true }, "both removals ended before the start was answered");
});

// A key that straddles each place Archil's words are cut: every one is redacted before the cut.
const STRADDLE_KEY = "kXq7Lr2Vw9Zt4Mn8Pb3Hj6Fd1Gs5Ac0Ye";
/** No 8-character window of `key` in `line`. */
const noWindow = (line, key) => {
  for (let at = 0; at + 8 <= key.length; at++) assert.ok(!line.includes(key.slice(at, at + 8)), `key characters ${at}-${at + 8} reached the line: ${line}`);
};
/** `max` characters before the key starts at `max - 10`, so a cut at `max` splits it. */
const across = (max, key) => `${"m".repeat(max - 10)}${key} was refused`;

test("archilAnswer redacts a key that straddles a message's cut at 300 before the cut", () => {
  const line = archilAnswer(new Error(across(300, STRADDLE_KEY)), [STRADDLE_KEY]);
  noWindow(line, STRADDLE_KEY);
  assert.match(line, /^Error: m+/);
});

test("archilAnswer redacts a key that straddles a request id's cut at 120 before the cut", () => {
  const line = archilAnswer(Object.assign(new Error("refused"), { status: 400, requestId: across(120, STRADDLE_KEY) }), [STRADDLE_KEY]);
  noWindow(line, STRADDLE_KEY);
  assert.match(line, /request id m+/);
});

test("archilAnswer redacts a key that straddles a body's cut at 300 under a cause before the cut", () => {
  const line = archilAnswer(new TypeError("fetch failed", { cause: Object.assign(new Error("refused"), { status: 400, body: across(300, STRADDLE_KEY) }) }), [STRADDLE_KEY]);
  noWindow(line, STRADDLE_KEY);
  assert.match(line, /body m+/);
});

test("archilAnswer redacts a key that straddles the cut of a layer that is not an object before the cut", () => {
  const line = archilAnswer(across(300, STRADDLE_KEY), [STRADDLE_KEY]);
  noWindow(line, STRADDLE_KEY);
});

test("a refused key of a folder's removal logs Archil's words with no 8 characters of a key that straddles their cut", async () => {
  const lines = [];
  const fake = new FakeArchilDisk();
  const ws0 = archilWorkspace(fake, "runs");
  await ws0.write("r9/work/a.bin", "x");
  const disk = new Proxy(fake, {
    get(target, name) {
      const value = Reflect.get(target, name, target);
      if (name === "deleteObjects") return async (keys) => keys.filter((key) => !key.endsWith("/")).map((key) => ({ key, code: "AccessDenied", message: "refused" }));
      if (name === "deleteObject") return async (key) => { if (!key.endsWith("/")) throw Object.assign(new Error(across(300, STRADDLE_KEY)), { status: 403 }); return value.call(target, key); };
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  const ws = archilWorkspace(disk, "runs", { tell: { runId: "r9", log: (line) => lines.push(line), secrets: [STRADDLE_KEY] } });
  await assert.rejects(ws.remove("r9", { recursive: true, force: true }));
  const line = lines.find((one) => one.includes("remove ") && one.includes("a.bin"));
  assert.ok(line, JSON.stringify(lines));
  noWindow(line, STRADDLE_KEY);
});

test("a refused start's files: left line has no 8 characters of an account key that straddles the cut of Archil's words", async (t) => {
  const lines = runnerLines(t);
  const { files, failing, launch } = await mode2(t, { backoff: { baseMs: 50, capMs: 50 }, undoBudgetMs: 200 });
  failing.fail = (key) => (key.includes("/inputs/") && key.endsWith("triton.whl.02.part") ? invalidPart() : undefined);
  failing.remove = () => new TypeError("fetch failed", { cause: Object.assign(new Error(across(300, FAKE_ARCHIL)), { code: "ERR_HTTP2_STREAM_ERROR" }) });
  await assert.rejects(files.place("run-cut", "agent-cut", launch()));
  const left = lines.find((line) => line.includes("run run-cut files: left:"));
  assert.ok(left, JSON.stringify(lines));
  noWindow(left, FAKE_ARCHIL);
  for (const line of lines) noWindow(line, FAKE_ARCHIL);
});
