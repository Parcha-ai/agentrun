// A run's big write is checked for the runner's secrets off the runner's event loop (workspace/held-files.ts, the worker
// in held-cut-worker.ts): a file of megabytes that is not text is read in one pass for every held value, seconds a MiB,
// and on the runner's thread that pass held its loop (its heartbeat, every claim it renews) until a supervisor killed the
// runner. A fal job's video saved into a Mode 2 run's folder took it there. The cut in the worker is the same cut: a text
// is cut in place, a file that is not text and holds a value is refused, a value across two streamed pieces is found; a
// check that misses its deadline refuses the write and the runner goes on. The values are fake canaries; no network.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

const { heldRedactorOf } = await import("../dist/runner/redact.js");
const { heldCuts, heldCutsPooled, heldCutTime, heldCutMs, heldCutStartWords, heldFilesWorkspace, heldFolderStore, HELD_BINARY_WORDS, HELD_INLINE_BYTES, HELD_LATE_WORDS, HELD_STREAM_WORDS, HELD_UNSERVED_WORDS, REFUSED_FILE } = await import("../dist/workspace/held-files.js");
const { apartWith } = await import("../dist/workspace/checks-apart.js");
const { heldCutAnswer } = await import("../dist/workspace/held-cut-worker.js");
const { localWorkspace } = await import("../dist/workspace/index.js");
const { falJob } = await import("../dist/fal-gateway.js");
const { bookedIn } = await import("../dist/paid-calls.js");

const CANARY = "not-a-secret-canary-held-cut-1";
const OTHERS = Array.from({ length: 19 }, (_, i) => `not-a-secret-canary-other-${i}-${"x".repeat(12)}`);
const redactor = () => heldRedactorOf([CANARY, ...OTHERS], []);
const MIB = 1024 * 1024;

/** The longest gap between ticks of a 20 ms timer while `work` runs: how long the event loop was held. */
async function loopHeldDuring(work) {
  let last = performance.now();
  let most = 0;
  const timer = setInterval(() => {
    const now = performance.now();
    most = Math.max(most, now - last);
    last = now;
  }, 20);
  try {
    const value = await work();
    return { value, heldMs: Math.max(most, performance.now() - last) };
  } finally {
    clearInterval(timer);
  }
}

function folder() {
  const dir = mkdtempSync(join(tmpdir(), "held-cut-"));
  return { dir, ws: localWorkspace(dir) };
}

/** Bytes that are not text (a NUL in them), `size` long, with `value` at `at` when given. */
function binary(size, value, at) {
  const bytes = randomBytes(size);
  bytes[0] = 0;
  if (value !== undefined) Buffer.from(value).copy(bytes, at);
  return bytes;
}

test("a write of megabytes that is not text is checked in the worker, and the event loop keeps turning while it is", { timeout: 120_000 }, async () => {
  const { dir, ws } = folder();
  const held = heldFilesWorkspace(ws, redactor());
  const data = binary(16 * MIB);
  const before = heldCutsPooled.data;
  const { heldMs } = await loopHeldDuring(() => held.write("big.bin", data));
  assert.equal(heldCutsPooled.data, before + 1, "checked in the worker");
  assert.ok(heldMs < 1_000, `the loop was held ${Math.round(heldMs)} ms`);
  assert.ok(readFileSync(join(dir, "big.bin")).equals(data), "written as it was");
});

test("the worker's check is the same check: a binary file holding a value is refused, a text has it cut in place, a small write is checked here", { timeout: 120_000 }, async () => {
  const { dir, ws } = folder();
  const said = [];
  const held = heldFilesWorkspace(ws, redactor(), undefined, (words) => said.push(words));
  // A value at the 64 KiB boundary of a whole write: the write is read whole.
  const leaky = binary(MIB, CANARY, HELD_INLINE_BYTES - 10);
  await assert.rejects(held.write("leaky.bin", leaky), (error) => error.code === "REFUSED" && error.message === `the file being written ${HELD_BINARY_WORDS}`);
  const text = `${"a line of a log, nothing to see\n".repeat(8_000)}key=${CANARY}\n${"more\n".repeat(100)}`;
  assert.ok(text.length > HELD_INLINE_BYTES);
  const before = heldCutsPooled.data;
  await held.write("log.txt", text);
  assert.equal(heldCutsPooled.data, before + 1);
  const written = readFileSync(join(dir, "log.txt"), "utf8");
  assert.equal(written, heldCuts(redactor()).data(text).data, "the cut the runner's thread makes");
  assert.ok(!written.includes(CANARY) && written.includes("key=[redacted]"));
  const small = heldCutsPooled.data;
  await held.write("small.txt", `key=${CANARY}`);
  assert.equal(heldCutsPooled.data, small, "a small write is checked on the loop");
  assert.equal(readFileSync(join(dir, "small.txt"), "utf8"), "key=[redacted]");
  // Its start said in the run's log: its kind and size, never its path or its bytes.
  assert.deepEqual(said, [heldCutStartWords("file", MIB), heldCutStartWords("text", Buffer.byteLength(text))]);
  assert.ok(said.every((words) => !words.includes("leaky") && !words.includes("log.txt") && !words.includes(CANARY)));
});

test("a value split across two pieces a sync streams is found, the pieces checked in the worker", { timeout: 120_000 }, async () => {
  const landed = [];
  const store = {
    put: async () => ({ ok: true }),
    putStream: async (path, size, chunks) => {
      for await (const chunk of chunks) landed.push(chunk.length);
      return { ok: true };
    },
    mkdir: async () => ({ ok: true }),
    remove: async () => ({ ok: true }),
    meta: async () => ({ ok: true }),
    entries: async () => ({ ok: true }),
    read: async () => ({ ok: true }),
    readMeta: async () => ({ ok: true }),
  };
  const held = heldFolderStore(store, redactor());
  const piece = 96 * 1024;
  const whole = binary(3 * piece);
  // The value's first half ends the first piece, its second half starts the second.
  const half = Math.floor(CANARY.length / 2);
  Buffer.from(CANARY).copy(whole, piece - half);
  async function* pieces() {
    for (let at = 0; at < whole.length; at += piece) yield whole.subarray(at, at + piece);
  }
  const before = heldCutsPooled.holds;
  const got = await held.putStream("synced.bin", whole.length, pieces());
  assert.equal(got.ok, false);
  assert.ok(JSON.stringify(got).includes(HELD_STREAM_WORDS), JSON.stringify(got));
  assert.ok(heldCutsPooled.holds > before, "the pieces were checked in the worker");
  assert.equal(landed.length, 1, "the piece that completes the value never lands");
});

test("a streamed piece whose check misses its deadline refuses the stream as unchecked, never as a value found", { timeout: 120_000 }, async () => {
  const store = {
    put: async () => ({ ok: true }),
    putStream: async (path, size, chunks) => {
      for await (const chunk of chunks) void chunk;
      return { ok: true };
    },
  };
  const held = heldFolderStore(store, redactor());
  heldCutTime.ms = () => 1;
  try {
    async function* pieces() {
      yield binary(2 * MIB);
    }
    const got = await held.putStream("synced.bin", 2 * MIB, pieces());
    assert.deepEqual(got, { ok: false, error: { code: "refused", message: `${REFUSED_FILE} ${HELD_LATE_WORDS}`, untilChanged: true } });
  } finally {
    heldCutTime.ms = heldCutMs;
  }
});

test("a check that misses its deadline refuses the write in words, and the runner goes on: the next write is checked and lands", { timeout: 120_000 }, async () => {
  const { dir, ws } = folder();
  const held = heldFilesWorkspace(ws, redactor());
  assert.equal(heldCutMs(200 * MIB), 320_000, "two minutes and a second a MiB: a 200 MiB video gets 320 s");
  heldCutTime.ms = () => 1;
  try {
    await assert.rejects(held.write("late.bin", binary(4 * MIB)), (error) => error.code === "REFUSED" && error.message === `${REFUSED_FILE} ${HELD_UNSERVED_WORDS}`);
  } finally {
    heldCutTime.ms = heldCutMs;
  }
  assert.throws(() => readFileSync(join(dir, "late.bin")), { code: "ENOENT" }, "nothing of it is written");
  const next = binary(MIB);
  await held.write("next.bin", next);
  assert.ok(readFileSync(join(dir, "next.bin")).equals(next), "a new worker took the next check");
});

test("a check that throws, the memory it asks for not there, is no answer: neither \"same\" nor a cut", () => {
  const spec = { base: [CANARY], held: [] };
  const text = `a plain line of text ${"and more of it ".repeat(1_000)}`;
  assert.deepEqual(heldCutAnswer({ id: 1, kind: "data", spec, data: text }), { id: 1, same: true });
  const { allocUnsafeSlow } = Buffer;
  Buffer.allocUnsafeSlow = () => {
    throw new RangeError("Array buffer allocation failed");
  };
  try {
    assert.deepEqual(heldCutAnswer({ id: 2, kind: "data", spec, data: `${text}.` }), { id: 2, failed: "RangeError" });
  } finally {
    Buffer.allocUnsafeSlow = allocUnsafeSlow;
  }
});

test("a fal job's video collected into a Mode 2 run's folder is checked off the loop: the loop keeps turning, and the video lands", { timeout: 120_000 }, async () => {
  const BASE = "https://gw.example";
  const MODEL = "fal-ai/kling-video/v2.1/standard/text-to-video";
  const REQ = "4b9c1d2e-0f3a-4c5b-9d6e-7f8a9b0c1d2e";
  const CDN = "https://v3.fal.media/files/zebra/out-1.mp4";
  // An MP4's first box, then 16 MiB that read as no text.
  const video = Buffer.concat([Buffer.from([0, 0, 0, 0x18, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d, 0, 0, 2, 0, 0x69, 0x73, 0x6f, 0x6d, 0x6d, 0x70, 0x34, 0x31]), binary(16 * MIB)]);
  const json = (body) => () => new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
  const routes = {
    [`GET ${BASE}/fal-requests/fal-ai/kling-video/requests/${REQ}/status`]: json({ status: "COMPLETED" }),
    [`GET ${BASE}/fal-requests/fal-ai/kling-video/requests/${REQ}`]: json({ video: { url: CDN, content_type: "video/mp4" } }),
  };
  const fetch = async (input, init = {}) => {
    const answer = routes[`${init.method ?? "GET"} ${String(input)}`];
    return answer ? answer() : new Response("{}", { status: 404, headers: { "content-type": "application/json" } });
  };
  const guard = {
    lookup: async () => ["93.184.216.34"],
    fetchImpl: async (url) => (url.href === CDN ? new Response(video, { status: 200, headers: { "content-type": "video/mp4" } }) : new Response("Not here.", { status: 404 })),
  };
  const { dir, ws } = folder();
  const work = heldFilesWorkspace(ws, redactor());
  const deps = { base: BASE, key: () => "sk-run-key-1", wait: async () => {}, fetch, work, guard, models: [MODEL], prices: { prices: new Map([[MODEL, 0.28]]) }, lengths: { ruleFor: async () => ({ why: "not read" }), sizeFor: async () => ({ why: "not read" }) } };
  const book = { admit: async () => ({}), settle: async () => {} };
  const before = heldCutsPooled.data;
  // Collected as a later call collects it: the job made, its request id named.
  const { value: answer, heldMs } = await loopHeldDuring(() => bookedIn({ call: "call-1", paid: book }, () => falJob({ model: MODEL, request_id: REQ }, deps)));
  assert.equal(answer.ok, true, JSON.stringify(answer));
  assert.equal(answer.files.length, 1, JSON.stringify(answer));
  assert.equal(heldCutsPooled.data, before + 1, "the video was checked in the worker");
  assert.ok(heldMs < 1_000, `the loop was held ${Math.round(heldMs)} ms`);
  assert.ok(readFileSync(join(dir, answer.files[0].path)).equals(video), "the video landed as it came");
});

test("a sync's file whose check had the worker to itself is refused until it changes; one that waited behind another's is sent again, and lands", { timeout: 120_000 }, async () => {
  const landed = [];
  const store = { put: async (path) => (landed.push(path), { ok: true, value: undefined }), putStream: async (path, size, chunks) => {
    for await (const chunk of chunks) void chunk;
    return { ok: true, value: undefined };
  } };
  // Two runs' folders, one check at a time of the files this long (checks-apart.ts).
  const [one, two] = [heldFolderStore(store, redactor()), heldFolderStore(store, redactor())];
  const late = { ok: false, error: { code: "refused", message: `${REFUSED_FILE} ${HELD_LATE_WORDS}`, untilChanged: true } };
  const again = { ok: false, error: { code: "refused", message: `${REFUSED_FILE} ${HELD_UNSERVED_WORDS}` } };
  // The process of the check before is gone by then: the next starts as it is asked.
  const processGone = () => new Promise((resolve) => setTimeout(resolve, 1_000));
  await processGone();
  // Less than a process takes to start, and a wait that is over while it is still there.
  const { waitMs } = apartWith;
  heldCutTime.ms = () => 20;
  apartWith.waitMs = 1;
  try {
    assert.deepEqual(await Promise.all([one.put("a.bin", binary(4 * MIB)), two.put("b.bin", binary(2 * MIB))]), [late, again]);
    await processGone();
    async function* pieces() {
      yield binary(2 * MIB);
    }
    assert.deepEqual(await Promise.all([one.put("a.bin", binary(4 * MIB)), two.putStream("c.bin", 2 * MIB, pieces())]), [late, again]);
  } finally {
    heldCutTime.ms = heldCutMs;
    apartWith.waitMs = waitMs;
  }
  assert.deepEqual(landed, []);
  assert.deepEqual(await two.put("b.bin", binary(2 * MIB)), { ok: true, value: undefined });
  assert.deepEqual(landed, ["b.bin"]);
});
