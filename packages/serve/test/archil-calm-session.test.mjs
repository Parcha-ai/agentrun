// Archil's S3 gateway resets HTTP/2 streams with NGHTTP2_ENHANCE_YOUR_CALM when one session carries too much at once. A
// refused start showed every try of a write (the SDK's own and serve's) landing on the session the gateway had told to
// calm down. Here, over a loopback HTTP/2 gateway with a throwaway self-signed certificate (the real SDK, real TLS, the
// session each call came on counted by the gateway):
// - a write the gateway resets twice and then takes lands, each try after a reset on a new session
//   (workspace/archil-disk.ts s3Session, renewS3Session);
// - a write over 16 MiB is a multipart upload, its parts sent one at a time (PART_CONCURRENCY), never one PUT; a part
//   reset is sent again under its own number, and a part reset on every try aborts its upload;
// - a sync of a run's folder says on its own step line how many tries of its puts broke off, and their network codes;
// - a session let go is closed, writes reset together share one new session, and every call keeps its disk and key.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import http2 from "node:http2";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { archilDisk, archilWorkspace } from "../dist/workspace/index.js";
import { syncOf } from "../dist/workspace/synced-folder.js";
import { stepMarks } from "../dist/step-marks.js";
import { SyncTally } from "../dist/workspace/sync-tally.js";
import { stepMarksOf } from "../scripts/run-steps.mjs";

// The gateway's certificate is a throwaway self-signed one, made for this process alone, which trusts it as no
// production server is told to.
process.env.NODE_TLS_REJECT_UNAUTHORIZED = "0";
process.removeAllListeners("warning");
const keepAlive = setInterval(() => {}, 1_000);
after(() => clearInterval(keepAlive));

const DISK = "dsk-00000000000000c1";
const MiB = 1024 * 1024;

/** A self-signed key and certificate in a fresh directory, or undefined when the openssl CLI can't make one. */
async function certificate(t) {
  const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "archil-calm-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const key = join(dir, "key.pem");
  const cert = join(dir, "cert.pem");
  const made = spawnSync("openssl", ["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes", "-keyout", key, "-out", cert, "-days", "1", "-subj", "/CN=127.0.0.1"], { stdio: "ignore" });
  return made.status === 0 ? { key: await readFile(key), cert: await readFile(cert) } : undefined;
}

/** A loopback control plane (HTTP/1, disk DISK) and S3 gateway (HTTP/2 over TLS), in memory. `calm(call, n)`: whether
 *  the n-th call (from 1) of its method and key is reset with ENHANCE_YOUR_CALM (true, or the code to reset it with)
 *  before any answer, and `bye(stream)` whether it ended the stream's session itself. Each call is kept
 *  with the session it came on (1 for the first the gateway saw), and how many part uploads were in flight at most. */
async function gateway(t, calm = () => false, bye = () => false) {
  const pem = await certificate(t);
  if (pem === undefined) return undefined;
  const control = createServer((request, response) => {
    if (request.method === "GET" && request.url === `/api/disks/${DISK}`) {
      response.writeHead(200, { "content-type": "application/json" });
      return response.end(JSON.stringify({ success: true, data: { id: DISK, name: "dev", organization: "o", status: "ready", provider: "aws", region: "aws-us-east-1", createdAt: "2026-11-08T00:00:00Z" } }));
    }
    response.writeHead(404);
    response.end();
  });
  const sessions = new Map();
  const calls = [];
  const counts = new Map();
  const objects = new Map();
  const uploads = new Map();
  let parts = 0;
  let open = 0;
  const completes = [];
  const aborts = [];
  let mostParts = 0;
  const s3 = http2.createSecureServer(pem);
  s3.on("session", (session) => {
    sessions.set(session, sessions.size + 1);
    open++;
    session.on("close", () => { open--; });
    session.on("error", () => {});
  });
  s3.on("stream", (stream, headers) => {
    stream.on("error", () => {});
    const url = new URL(headers[":path"], "https://loopback");
    const method = headers[":method"];
    const key = url.pathname.slice(DISK.length + 2).split("/").map(decodeURIComponent).join("/");
    const n = (counts.get(`${method} ${key}`) ?? 0) + 1;
    counts.set(`${method} ${key}`, n);
    const call = { method, key, query: url.search, session: sessions.get(stream.session), auth: headers.authorization, disk: url.pathname.split("/")[1] };
    calls.push(call);
    if (call.method === "PUT" && bye(stream)) return;
    const reset = calm(call, n);
    if (reset !== false) return stream.close(reset === true ? http2.constants.NGHTTP2_ENHANCE_YOUR_CALM : reset);
    const isPart = method === "PUT" && url.searchParams.has("partNumber");
    if (isPart) mostParts = Math.max(mostParts, ++parts);
    const chunks = [];
    stream.on("data", (chunk) => chunks.push(chunk));
    stream.on("end", async () => {
      const body = Buffer.concat(chunks);
      const answer = (status, extra = {}, text = "") => {
        if (stream.closed) return;
        stream.respond({ ":status": status, ...extra });
        stream.end(text);
      };
      if (method === "POST" && url.searchParams.has("uploads")) {
        const id = `up-${uploads.size + 1}`;
        uploads.set(id, []);
        return answer(200, { "content-type": "application/xml" }, `<?xml version="1.0" encoding="UTF-8"?><InitiateMultipartUploadResult><Bucket>${DISK}</Bucket><Key>${key}</Key><UploadId>${id}</UploadId></InitiateMultipartUploadResult>`);
      }
      if (isPart) {
        // Held a little, so parts sent together are in flight together.
        await new Promise((resolve) => setTimeout(resolve, 100));
        parts--;
        uploads.get(url.searchParams.get("uploadId"))[Number(url.searchParams.get("partNumber")) - 1] = body;
        return answer(200, { etag: `"p${url.searchParams.get("partNumber")}"` });
      }
      if (method === "DELETE" && url.searchParams.has("uploadId")) {
        aborts.push({ key, uploadId: url.searchParams.get("uploadId") });
        return answer(204);
      }
      if (method === "POST" && url.searchParams.has("uploadId")) {
        completes.push(body.toString());
        objects.set(key, Buffer.concat(uploads.get(url.searchParams.get("uploadId"))));
        return answer(200, { "content-type": "application/xml" }, `<?xml version="1.0" encoding="UTF-8"?><CompleteMultipartUploadResult><Key>${key}</Key><ETag>"whole"</ETag></CompleteMultipartUploadResult>`);
      }
      if (method === "PUT") {
        objects.set(key, body);
        return answer(200, { etag: '"one"' });
      }
      if (method === "DELETE") {
        objects.delete(key);
        return answer(204);
      }
      answer(405);
    });
  });
  await Promise.all([new Promise((resolve) => control.listen(0, "127.0.0.1", resolve)), new Promise((resolve) => s3.listen(0, "127.0.0.1", resolve))]);
  t.after(async () => {
    for (const session of sessions.keys()) session.destroy();
    control.closeAllConnections();
    await Promise.all([new Promise((resolve) => control.close(resolve)), new Promise((resolve) => s3.close(resolve))]);
  });
  const disk = archilDisk({ disk: DISK, region: "aws-us-east-1", key: async () => "loopback-dummy", baseUrl: `http://127.0.0.1:${control.address().port}`, s3BaseUrl: `https://127.0.0.1:${s3.address().port}/` });
  return { disk, calls, objects, mostParts: () => mostParts, open: () => open, sessionCount: () => sessions.size, completes, aborts };
}

test("a write the S3 gateway reset twice with ENHANCE_YOUR_CALM lands on the third try, each try after a reset on a new HTTP/2 session", async (t) => {
  const at = "runs/r1/work/inputs/big.bin.part00";
  const gw = await gateway(t, (call, n) => call.method === "PUT" && call.key === at && n <= 2);
  if (gw === undefined) return t.skip("the openssl CLI could not make a self-signed certificate");
  t.mock.method(console, "error", () => {});
  const bytes = Buffer.alloc(256 * 1024, 0x61);
  const outcome = await archilWorkspace(gw.disk, "runs/r1/work").write("inputs/big.bin.part00", bytes).then(() => "written", (error) => error);
  assert.equal(outcome, "written");
  const puts = gw.calls.filter((call) => call.method === "PUT" && call.key === at);
  assert.equal(puts.length, 3, "2 reset, then the one that landed");
  assert.notEqual(puts[1].session, puts[0].session, `the try after the first reset is on a new session (sessions ${puts.map((call) => call.session)})`);
  assert.notEqual(puts[2].session, puts[1].session, `the try after the second reset is on a new session (sessions ${puts.map((call) => call.session)})`);
  assert.ok(gw.objects.get(at)?.equals(bytes), "the bytes landed whole");
});

for (const [how, code] of [["closed with no error", http2.constants.NGHTTP2_NO_ERROR], ["cancelled", http2.constants.NGHTTP2_CANCEL]]) {
  test(`a write whose stream was ${how} before any answer is not told as landed: its next try goes on a new session, and the writes beside it land`, async (t) => {
    const at = "runs/r1/work/inputs/closed.bin";
    const gw = await gateway(t, (call, n) => call.method === "PUT" && call.key === at && n <= 2 && code);
    if (gw === undefined) return t.skip("no openssl");
    t.mock.method(console, "error", () => {});
    const ws = archilWorkspace(gw.disk, "runs/r1/work");
    const names = ["closed.bin", ...Array.from({ length: 8 }, (_, i) => `beside${i}.bin`)];
    const outcomes = await Promise.all(names.map((name) => ws.write(`inputs/${name}`, Buffer.from(name)).then(() => "written", (error) => String(error))));
    assert.deepEqual(outcomes, names.map(() => "written"));
    const puts = gw.calls.filter((call) => call.method === "PUT" && call.key === at);
    assert.equal(puts.length, 3, "2 closed, then the one that landed");
    assert.equal(new Set(puts.map((call) => call.session)).size, 3, `each try on a session of its own (sessions ${puts.map((call) => call.session)})`);
    for (const name of names) assert.equal(gw.objects.get(`runs/r1/work/inputs/${name}`)?.toString(), name);
  });
}

test("writes under way when the gateway says goodbye with no error all land, the unanswered ones sent again", async (t) => {
  let said = false;
  const gw = await gateway(t, () => false, (stream) => {
    if (said) return false;
    said = true;
    // No stream was taken: each one under way is the client's to send again.
    stream.session.goaway(http2.constants.NGHTTP2_NO_ERROR, 0);
    setTimeout(() => stream.session.destroy(), 20);
    return true;
  });
  if (gw === undefined) return t.skip("no openssl");
  t.mock.method(console, "error", () => {});
  const ws = archilWorkspace(gw.disk, "runs/r1/work");
  const names = Array.from({ length: 8 }, (_, i) => `bye${i}.bin`);
  const outcomes = await Promise.all(names.map((name) => ws.write(`inputs/${name}`, Buffer.from(name)).then(() => "written", (error) => String(error))));
  assert.deepEqual(outcomes, names.map(() => "written"));
  for (const name of names) assert.equal(gw.objects.get(`runs/r1/work/inputs/${name}`)?.toString(), name);
  assert.ok(gw.sessionCount() >= 2, `the rest went on a new session (${gw.sessionCount()})`);
});

test("a write over 16 MiB is a multipart upload whose parts go one at a time, never one PUT of it all", async (t) => {
  const at = "runs/r1/work/inputs/big.bin.part01";
  const gw = await gateway(t);
  if (gw === undefined) return t.skip("the openssl CLI could not make a self-signed certificate");
  const bytes = Buffer.alloc(40 * MiB);
  for (let i = 0; i < bytes.length; i += 4096) bytes[i] = (i / 4096) % 251;
  await archilWorkspace(gw.disk, "runs/r1/work").write("inputs/big.bin.part01", bytes);
  const ofIt = gw.calls.filter((call) => call.key === at);
  assert.deepEqual(ofIt.filter((call) => call.method === "PUT" && call.query === ""), [], "no single PUT of the whole file");
  assert.equal(ofIt.filter((call) => call.method === "POST" && call.query === "?uploads=").length, 1, "one multipart upload begun");
  assert.deepEqual(ofIt.filter((call) => call.method === "PUT").map((call) => new URLSearchParams(call.query).get("partNumber")).sort(), ["1", "2", "3"], "16 MiB parts");
  assert.equal(gw.mostParts(), 1, "one part in flight at a time");
  assert.ok(gw.objects.get(at)?.equals(bytes), "assembled whole");
});

test("sessions let go after resets are closed, not kept: after 9 resets over 3 writes at most one is open, and every call kept its disk and key", async (t) => {
  const gw = await gateway(t, (call, n) => call.method === "PUT" && n <= 3);
  if (gw === undefined) return t.skip("no openssl");
  t.mock.method(console, "error", () => {});
  const ws = archilWorkspace(gw.disk, "runs/r1/work");
  for (const name of ["a.bin", "b.bin", "c.bin"]) assert.equal(await ws.write(`inputs/${name}`, Buffer.alloc(1024, 1)).then(() => "written", (error) => error), "written", name);
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.ok(gw.sessionCount() >= 10, `a new session after each reset (${gw.sessionCount()})`);
  assert.ok(gw.open() <= 1, `old sessions closed: ${gw.open()} of ${gw.sessionCount()} still open`);
  assert.deepEqual([...new Set(gw.calls.map((call) => `${call.disk} ${call.auth}`))], [`${DISK} Bearer loopback-dummy`], "every call, before and after a renewal, on the same disk with the same key");
});

test("8 writes reset at once share one new session, the storm not multiplied by its writers", async (t) => {
  const gw = await gateway(t, (call, n) => call.method === "PUT" && n === 1);
  if (gw === undefined) return t.skip("no openssl");
  t.mock.method(console, "error", () => {});
  const ws = archilWorkspace(gw.disk, "runs/r1/work");
  // One write first, so the 8 meet a session that is already open.
  await ws.write("inputs/warm.bin", Buffer.alloc(16, 1)).catch(() => undefined);
  const before = gw.sessionCount();
  const outcomes = await Promise.all(Array.from({ length: 8 }, (_, i) => ws.write(`inputs/s${i}.bin`, Buffer.alloc(1024, i)).then(() => "written", (error) => String(error))));
  assert.deepEqual(outcomes, Array(8).fill("written"));
  assert.ok(gw.sessionCount() - before <= 2, `sessions opened for 8 writes reset together: ${gw.sessionCount() - before}`);
});

test("a part reset twice is sent again under its own number, and the completion names each part's etag in order", async (t) => {
  let part2 = 0;
  const gw = await gateway(t, (call) => call.method === "PUT" && new URLSearchParams(call.query).get("partNumber") === "2" && ++part2 <= 2);
  if (gw === undefined) return t.skip("no openssl");
  t.mock.method(console, "error", () => {});
  const at = "runs/r1/work/inputs/big.bin";
  const bytes = Buffer.alloc(40 * MiB);
  for (let i = 0; i < bytes.length; i += 4096) bytes[i] = (i / 4096) % 251;
  await archilWorkspace(gw.disk, "runs/r1/work").write("inputs/big.bin", bytes);
  const partCalls = gw.calls.filter((call) => call.key === at && call.method === "PUT").map((call) => new URLSearchParams(call.query).get("partNumber"));
  assert.deepEqual(partCalls, ["1", "2", "2", "2", "3"], "part 2 again under its own number");
  assert.equal(gw.calls.filter((call) => call.key === at && call.method === "POST" && call.query === "?uploads=").length, 1, "one upload begun");
  assert.equal(gw.completes.length, 1);
  assert.deepEqual([...gw.completes[0].matchAll(/<PartNumber>(\d+)<\/PartNumber>/g)].map((m) => m[1]), ["1", "2", "3"], "each part once, in order");
  for (const n of ["1", "2", "3"]) assert.match(gw.completes[0], new RegExp(`<PartNumber>${n}</PartNumber><ETag>[^<]*p${n}[^<]*</ETag>`), `part ${n} with its own etag`);
  assert.deepEqual(gw.aborts, [], "nothing aborted");
  assert.ok(gw.objects.get(at)?.equals(bytes), "assembled whole");
});

test("a multipart write whose part is reset on every try fails and aborts its upload, leaving nothing staged", async (t) => {
  const gw = await gateway(t, (call) => call.method === "PUT" && new URLSearchParams(call.query).get("partNumber") === "2");
  if (gw === undefined) return t.skip("no openssl");
  t.mock.method(console, "error", () => {});
  const at = "runs/r1/work/inputs/never.bin";
  const outcome = await archilWorkspace(gw.disk, "runs/r1/work").write("inputs/never.bin", Buffer.alloc(40 * MiB, 7)).then(() => "written", (error) => error);
  assert.notEqual(outcome, "written");
  const begun = gw.calls.filter((call) => call.key === at && call.method === "POST" && call.query === "?uploads=").length;
  assert.equal(begun, 1);
  assert.deepEqual(gw.aborts, [{ key: at, uploadId: "up-1" }], "the upload it began is aborted");
  assert.equal(gw.completes.length, 0, "never completed");
  assert.equal(gw.objects.has(at), false);
});

test("a sync whose puts were reset and landed on a later try says how many tries broke off, why, when and which try of what kind, its own alone; one with none says nothing of it", async (t) => {
  const gw = await gateway(t, (call, n) => call.method === "PUT" && ((call.key.endsWith("one-secret.txt") && n <= 2) || (call.key.endsWith("two.txt") && n <= 1 && http2.constants.NGHTTP2_NO_ERROR)));
  if (gw === undefined) return t.skip("no openssl");
  const store = archilWorkspace(gw.disk, "runs/r1/work").syncStore();
  const lines = [];
  /** A run's sync that puts `paths`, all at once. */
  const syncing = (run, paths) => syncOf({ folder: { async sync() {
    const put = await Promise.all(paths.map((path) => store.put(path, Buffer.from(path))));
    return put.find((one) => !one.ok) ?? { ok: true, value: { put: put.length, mkdir: 0, removed: 0, meta: false } };
  } } }, stepMarks(run, (line) => void lines.push(line)))();
  const got = await Promise.all([syncing("run_a", ["one-secret.txt", "two.txt", "three.txt"]), syncing("run_b", ["four.txt"])]);
  assert.deepEqual(got.map((one) => one.ok), [true, true]);
  const said = Object.fromEntries(stepMarksOf(lines.join("\n")).map((mark) => [mark.run, mark.fields]));
  assert.equal(said.run_a.broke, "3", JSON.stringify(said));
  assert.deepEqual(said.run_a.broke_why.split(",").sort(), ["ERR_HTTP2_STREAM_ERROR", "UND_ERR_INFO"]);
  const breaks = said.run_a.broke_at.split(",").map((one) => one.split("/"));
  assert.deepEqual(breaks.map(([, , tried, kind]) => `${tried} ${kind}`).sort(), ["1 closed", "1 closed", "2 closed"]);
  assert.equal(said.run_a.broke_after.split(",").length, 3);
  assert.deepEqual([said.run_a.store_calls, said.run_b.store_calls], ["3", "1"]);
  assert.ok(Number(said.run_a.store_ms) > 0);
  for (const [at, still] of breaks) assert.match(`${at} ${still}`, /^\d+s \d+s$/);
  assert.ok(!lines.join("\n").includes("secret"), "no call's key is in the line");
  for (const field of ["broke", "broke_why", "broke_at", "broke_after", "checks"]) assert.ok(!(field in said.run_b), JSON.stringify(said.run_b));
  for (const line of lines) assert.ok(!/secret|runs\/|dsk-|loopback/.test(line), `a sync line carries a path, a disk or a key: ${line}`);
});

test("a sync that is cut ends the write it has out and sends none after it, and another run's write out on the same session lands", async (t) => {
  let gw;
  const out = new Map();
  gw = await gateway(t, (call) => call.key.endsWith("again.txt"), (stream) => {
    const { key } = gw.calls.at(-1);
    if (!/(?:mine|theirs)\.txt$/.test(key)) return false;
    out.set(key.split("/").at(-1), stream);
    return true;
  });
  if (gw === undefined) return t.skip("no openssl");
  const store = archilWorkspace(gw.disk, "runs/r1/work").syncStore();
  const syncing = (paths, cut) => syncOf({ ...(cut ? { cut } : {}), folder: { async sync() {
    const put = await Promise.all(paths.map((path) => store.put(path, Buffer.from(path))));
    const failed = put.find((one) => !one.ok);
    return failed ?? { ok: true, value: { put: put.length, mkdir: 0, removed: 0, meta: false } };
  } } })();
  const cut = new AbortController();
  const [mine, theirs] = [syncing(["mine.txt"], cut), syncing(["theirs.txt"])];
  const began = Date.now();
  while (out.size < 2 && Date.now() - began < 10_000) await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(out.size, 2, "both writes are out");
  assert.equal(gw.sessionCount(), 1, "on one session");
  const closed = new Promise((resolve) => out.get("mine.txt").once("close", resolve));
  cut.abort(new Error("handed over"));
  assert.equal((await mine).ok, false);
  await closed;
  const calls = gw.calls.length;
  assert.equal((await syncing(["again.txt"], cut)).ok, false);
  assert.equal(gw.calls.length, calls, "nothing is sent after the cut, no try of the one that was out either");
  out.get("theirs.txt").respond({ ":status": 200, etag: '"one"' });
  out.get("theirs.txt").end();
  assert.equal((await theirs).ok, true);
  assert.equal(gw.sessionCount(), 1);
});

for (const handedOver of [true, false]) {
  test(handedOver ? "writes a runner still has out when the next one saves the folder whole: cut at its hand-over, they change nothing the next one saved" : "the same writes with no cut are still tried again (control)", async (t) => {
    let gw;
    const held = [];
    let hold = true;
    gw = await gateway(t, () => false, (stream) => hold && held.push(stream) > 0);
    if (gw === undefined) return t.skip("no openssl");
    const [old, next] = [0, 1].map(() => archilWorkspace(gw.disk, "runs/r1/work").syncStore());
    const cut = new AbortController();
    const syncing = syncOf({ cut, folder: { async sync() {
      const put = await Promise.all(["report.txt", "gone.txt"].map((path) => old.put(path, Buffer.from("older"))));
      return put.find((one) => !one.ok) ?? { ok: true, value: { put: put.length, mkdir: 0, removed: 0, meta: false } };
    } } })();
    const began = Date.now();
    while (held.length < 2 && Date.now() - began < 10_000) await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(held.length, 2, "both writes are out");
    hold = false;
    if (handedOver) cut.abort(new Error("handed over"));
    assert.equal((await next.put("report.txt", Buffer.from("newer"))).ok, true);
    assert.equal((await next.remove("gone.txt", "file")).ok, true);
    for (const stream of held) if (!stream.closed) stream.close(http2.constants.NGHTTP2_ENHANCE_YOUR_CALM);
    assert.equal((await syncing).ok, !handedOver);
    // Longer than the client waits before its next try.
    await new Promise((resolve) => setTimeout(resolve, 3_000));
    const text = (name) => gw.objects.get(`runs/r1/work/${name}`)?.toString();
    assert.deepEqual([text("report.txt"), text("gone.txt")], handedOver ? ["newer", undefined] : ["older", "older"]);
  });
}

test("a 503 is a broken-off try and an answer too: a reset after it is told as so long since that answer, not since the sync began", (t) => {
  let now = 0;
  t.mock.method(performance, "now", () => now);
  const tally = new SyncTally();
  tally.asked("PUT a");
  now = 30_000;
  tally.broke("PUT a", { status: 503 });
  tally.asked("PUT a");
  now = 35_000;
  tally.broke("PUT a", { error: new Error("other side closed") });
  assert.equal(tally.fields().broke_at, "30s/30s/1/other,35s/5s/2/closed");
});

test("a sync says how many store calls were answered, the time at least one was out, and how many had been answered at each break; what waits between two tries is not counted", (t) => {
  let now = 0;
  t.mock.method(performance, "now", () => now);
  const at = (ms, does) => { now = ms; does(); };
  const tally = new SyncTally();
  assert.deepEqual(tally.fields(), {});
  at(100, () => tally.asked("PUT a"));
  at(200, () => tally.asked("PUT b"));
  at(400, () => tally.answered("PUT a"));
  at(500, () => tally.broke("PUT b", { error: new Error("other side closed") }));
  at(900, () => tally.asked("PUT b"));
  assert.deepEqual([tally.fields().store_calls, tally.fields().store_ms], [1, 400]);
  at(1_000, () => void 0);
  assert.equal(tally.fields().store_ms, 500, "one still out counts up to now");
  at(1_100, () => tally.answered("PUT b"));
  at(5_000, () => void 0);
  const { store_calls, store_ms, broke_after } = tally.fields();
  assert.deepEqual([store_calls, store_ms, broke_after], [2, 600, "1"]);
});
