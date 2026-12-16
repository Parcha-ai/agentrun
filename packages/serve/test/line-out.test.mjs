// Serve's lines to a regular file go out from the thread pool through a bounded queue (line-out.ts): in order, a line
// that does not fit dropped and counted, the count said once there is room, a close's flush bounded, and what is still
// queued written as the process exits, a fatal exit's last line included.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { closeSync, mkdtempSync, openSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { Writable } from "node:stream";
import { test } from "node:test";

const { errRoom, LINE_QUEUE_BYTES, OUTPUT_ROOM_BYTES, lineWriter, runnerLine } = await import("../dist/line-out.js");

/** Writes a test answers itself: each write waits in `pending` until answered; writeSync lands at once. */
function heldWrites() {
  const pending = [];
  const landed = [];
  return {
    pending,
    landed,
    text: () => Buffer.concat(landed).toString(),
    writes: {
      write: (fd, buffer, done) => pending.push({ buffer, done }),
      writeSync: (fd, buffer) => (landed.push(Buffer.from(buffer)), buffer.length),
    },
    /** Answers the oldest write: all of it, `written` bytes of it, or `error`. */
    answer({ written, error } = {}) {
      const { buffer, done } = pending.shift();
      if (error) return done(Object.assign(new Error(error), { code: error }), 0);
      const n = written ?? buffer.length;
      landed.push(Buffer.from(buffer.subarray(0, n)));
      done(null, n);
    },
  };
}

const settle = () => new Promise((resolve) => setImmediate(resolve));

test("lines go out in order, one write in flight at a time, the queued ones batched behind it", async () => {
  const fd = heldWrites();
  const out = lineWriter(9, { writes: fd.writes });
  out.line("one");
  out.line("two");
  out.line("three");
  assert.equal(fd.pending.length, 1, "one write in flight");
  fd.answer();
  assert.equal(fd.pending.length, 1, "the two queued behind it go in one write");
  fd.answer();
  assert.equal(fd.text(), "one\ntwo\nthree\n");
  assert.equal(await out.flush(10), true);
});

test("a write that is not answered never holds more than the queue's bound: the lines past it are dropped, and counted once there is room", async () => {
  const fd = heldWrites();
  const out = lineWriter(9, { writes: fd.writes, maxBytes: 100 });
  for (let i = 0; i < 10; i++) out.line(`line ${i} of ten`);
  // "line 0 of ten\n" is 14 bytes: seven fit in 100, the eighth does not.
  assert.equal(out.dropped, 3, "three lines dropped");
  assert.equal(await out.flush(30), false, "a flush whose writes are not answered gives up at its bound");
  fd.answer();
  fd.answer();
  assert.equal(await out.flush(30), true);
  out.line("after");
  fd.answer();
  const lines = fd.text().trim().split("\n");
  assert.deepEqual(lines.slice(0, 7), Array.from({ length: 7 }, (_, i) => `line ${i} of ten`));
  assert.match(lines[7], /^at=\S+ event=log_lines_dropped lines=3$/, "the count before the next line");
  assert.equal(lines[8], "after");
  assert.equal(out.dropped, 0);
});

test("a write the fd answered in part goes on from where it stopped; EAGAIN tries it again", async () => {
  const fd = heldWrites();
  const out = lineWriter(9, { writes: fd.writes });
  out.line("abcdef");
  fd.answer({ written: 2 });
  assert.equal(fd.pending.length, 1, "the rest is written");
  fd.answer({ error: "EAGAIN" });
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.equal(fd.pending.length, 1, "tried again after a wait");
  fd.answer();
  assert.equal(fd.text(), "abcdef\n");
});

test("a fd that is gone (EPIPE) drops what is queued and every line after, and a flush does not wait for it", async () => {
  const fd = heldWrites();
  const out = lineWriter(9, { writes: fd.writes });
  out.line("one");
  out.line("two");
  fd.answer({ error: "EPIPE" });
  out.line("three");
  await settle();
  assert.equal(fd.pending.length, 0);
  assert.equal(await out.flush(1_000), true);
  assert.equal(fd.text(), "");
});

test("drainSync writes what is queued, its drop count included, leaving the write in flight to the thread pool", () => {
  const fd = heldWrites();
  const out = lineWriter(9, { writes: fd.writes, maxBytes: 14 });
  out.line("first");
  out.line("second");
  out.line("third, too long to fit");
  out.drainSync();
  const lines = fd.text().trim().split("\n");
  assert.equal(lines[0], "second", "the queued line, not the one in flight");
  assert.match(lines[1], /event=log_lines_dropped lines=1$/);
});

/** A process whose stderr is a regular file, writing serve lines its disk never answers from the thread pool, then
 *  ending as `how` says. Returns what the file holds. */
async function exiting(how) {
  const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "agentrun-line-out-"));
  const file = join(dir, "err.log");
  const err = openSync(file, "w");
  const lineOut = new URL("../dist/line-out.js", import.meta.url).href;
  const code = `
    import fs from "node:fs";
    const { errLine } = await import(${JSON.stringify(lineOut)});
    fs.write = () => {};
    errLine("first");
    errLine("the last line before the end");
    ${how}
  `;
  try {
    const env = { ...process.env };
    delete env.NODE_TEST_CONTEXT;
    const child = spawn(process.execPath, ["--input-type=module", "-e", code], { stdio: ["ignore", "ignore", err], env });
    const exit = await new Promise((resolve) => child.on("exit", resolve));
    return { exit, text: readFileSync(file, "utf8") };
  } finally {
    closeSync(err);
    rmSync(dir, { recursive: true, force: true });
  }
}

test("a process.exit still writes the last lines queued for a file", async () => {
  const { exit, text } = await exiting("process.exit(3);");
  assert.equal(exit, 3);
  assert.match(text, /the last line before the end\n/);
});

test("a throw no one catches still writes the last lines queued for a file", async () => {
  const { exit, text } = await exiting("throw new Error('fatal');");
  assert.equal(exit, 1);
  assert.match(text, /the last line before the end\n/);
  assert.match(text, /Error: fatal/);
});

test("a runner's log line is written in the runner's name at info, and the run its writer names goes with it to its record", () => {
  const written = [];
  const write = (...args) => void written.push(args);
  runnerLine("run r1 wrote: at=2026-12-16T00:00:00.000Z event=step run=other step=x ms=1", "r1", write);
  runnerLine("a sweep failed", undefined, write);
  assert.deepEqual(written, [
    ["agentrun-serve runner: run r1 wrote: at=2026-12-16T00:00:00.000Z event=step run=other step=x ms=1", "info", "r1"],
    ["agentrun-serve runner: a sweep failed", "info", undefined],
  ]);
});

test("stderr has no room while a pipe holds LINE_QUEUE_BYTES of its lines unwritten, or a file's queue OUTPUT_ROOM_BYTES, and has room again once it drains", { timeout: 60_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "err-room-"));
  try {
    const lineOut = pathToFileURL(join(import.meta.dirname, "../dist/line-out.js")).href;
    const script = `
      const { errLine, errRoom, LINE_QUEUE_BYTES } = await import(${JSON.stringify(lineOut)});
      const line = "x".repeat(64 * 1024);
      // Until the stream holds the bound unwritten (the kernel's buffer takes some first); a file's lines never reach it.
      for (let n = 0; n < 256 && process.stderr.writableLength < LINE_QUEUE_BYTES; n++) errLine(line, null);
      const waits = errRoom();
      process.stdout.write(waits ? "waits\\n" : "now\\n");
      if (waits) { await waits; process.stdout.write("drained\\n"); }
    `;
    // A pipe nobody reads yet: once its reader reads, the lines drain.
    const piped = spawn(process.execPath, ["--input-type=module", "-e", script], { stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    piped.stdout.on("data", (chunk) => {
      out += chunk;
      if (out.includes("waits") || out.includes("now")) piped.stderr.resume();
    });
    const code = await new Promise((resolve) => piped.on("close", resolve));
    assert.equal(code, 0);
    assert.equal(out, "waits\ndrained\n");
    // A file: its queue holds more than OUTPUT_ROOM_BYTES (the lines past the queue's bound dropped), and is written out.
    const fd = openSync(join(dir, "err"), "w");
    const filed = spawn(process.execPath, ["--input-type=module", "-e", script], { stdio: ["ignore", "pipe", fd] });
    closeSync(fd);
    let fileOut = "";
    filed.stdout.on("data", (chunk) => (fileOut += chunk));
    assert.equal(await new Promise((resolve) => filed.on("close", resolve)), 0);
    assert.equal(fileOut, "waits\ndrained\n");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("writers that wait on one stream share one wait, and its listeners are the one wait's", async () => {
  const pending = [];
  const stream = new Writable({ highWaterMark: 1, write: (chunk, encoding, done) => void pending.push(done) });
  stream.write(Buffer.alloc(LINE_QUEUE_BYTES));
  stream.write(Buffer.alloc(1));
  const first = errRoom(stream);
  assert.ok(first, "no room while the bound is unwritten");
  for (let n = 0; n < 20; n++) assert.equal(errRoom(stream), first, "the same wait for every writer");
  assert.equal(stream.listenerCount("drain"), 1);
  while (pending.length) pending.shift()();
  await first;
  assert.equal(errRoom(stream), undefined, "room once it drains");
  assert.equal(stream.listenerCount("drain"), 0, "its listeners gone with it");
});

test("a file's queue has no room for a writer that can wait from `limit` bytes queued, one wait for every caller, and room once written below it", async () => {
  const fd = heldWrites();
  const out = lineWriter(9, { writes: fd.writes, maxBytes: 100 });
  out.line("x".repeat(9)); // 10 bytes, in flight
  out.line("y".repeat(9)); // 20 queued
  assert.equal(out.room(21), undefined, "room below the limit");
  const wait = out.room(20);
  assert.ok(wait, "none at the limit");
  assert.equal(out.room(20), wait, "the same wait for every caller");
  let roomy = false;
  void wait.then(() => (roomy = true));
  fd.answer();
  await settle();
  assert.equal(roomy, true, "room once fewer than the limit are queued");
  assert.equal(out.room(20), undefined);
  out.line("z".repeat(19));
  const gone = out.room(10);
  assert.ok(gone);
  fd.answer({ error: "EPIPE" });
  await gone;
  assert.equal(out.room(10), undefined, "a fd that is gone never holds a writer");
});

test("a pipe has room below LINE_QUEUE_BYTES unwritten and none from it", () => {
  const at = (writableLength) => errRoom({ writableLength, destroyed: false, once() {}, off() {} });
  assert.equal(at(LINE_QUEUE_BYTES - 1), undefined);
  assert.ok(at(LINE_QUEUE_BYTES));
});

test("with stderr a file, a run's flood of lines waits for the file's queue: the runner's own lines and the run's are all written, none dropped", { timeout: 120_000 }, async () => {
  const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "err-flood-"));
  try {
    const lineOut = pathToFileURL(join(import.meta.dirname, "../dist/line-out.js")).href;
    const outputLines = pathToFileURL(join(import.meta.dirname, "../dist/runner/output-lines.js")).href;
    // The runner's path for a run's output (run-child-host.ts childLoop): its lines read in turns, each written with
    // runnerLine while errRoom has room; the runner's own lines meanwhile, every millisecond, never waiting.
    const script = `
      import { Readable } from "node:stream";
      const { errRoom, runnerLine } = await import(${JSON.stringify(lineOut)});
      const { eachOutputLine } = await import(${JSON.stringify(outputLines)});
      const LINES = 300_000;
      const chunk = "a\\n".repeat(32 * 1024);
      let sent = 0;
      const flood = new Readable({ read() { this.push(sent < LINES ? chunk : null); sent += 32 * 1024; } });
      let own = 0;
      const said = setInterval(() => runnerLine("own " + own++), 1);
      await eachOutputLine(flood, (head) => runnerLine("run a wrote on stderr: " + head, "a"), () => errRoom());
      clearInterval(said);
      runnerLine("own total " + own);
    `;
    const file = join(dir, "err");
    const fd = openSync(file, "w");
    const env = { ...process.env };
    delete env.NODE_TEST_CONTEXT;
    const child = spawn(process.execPath, ["--input-type=module", "-e", script], { stdio: ["ignore", "ignore", fd], env });
    closeSync(fd);
    assert.equal(await new Promise((resolve) => child.on("exit", resolve)), 0);
    const lines = readFileSync(file, "utf8").trimEnd().split("\n");
    assert.deepEqual(lines.filter((line) => line.includes("log_lines_dropped")), [], "no line is dropped");
    assert.equal(lines.filter((line) => line === "agentrun-serve runner: run a wrote on stderr: a").length, Math.ceil(300_000 / 32_768) * 32_768);
    const total = Number(lines.at(-1).match(/own total (\d+)$/)?.[1]);
    assert.ok(total > 0, lines.at(-1));
    const own = new Set(lines.filter((line) => /^agentrun-serve runner: own \d+$/.test(line)));
    assert.equal(own.size, total, "every one of the runner's own lines is written");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
