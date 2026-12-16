// A run's process's stdout and stderr, read by its runner as lines (runner/output-lines.ts): each line to its writer as
// its head and its size, in turns that leave the runner's thread to its other work between them, and the reading stopped
// while the writer has no room, so the process's writes wait in its pipe. A run's end does not stop it: a stream is let
// go only once it stays open after the end, quiet or giving more than its pipe could have held.
import assert from "node:assert/strict";
import { performance } from "node:perf_hooks";
import { PassThrough } from "node:stream";
import { test } from "node:test";

const { eachOutputLine, outputsWritten, OUTPUT_HEAD_CHARS, OUTPUT_TURN_MS, END_QUIET_MS, END_READ_BYTES } = await import("../dist/runner/output-lines.js");

const tick = () => new Promise((resolve) => setImmediate(resolve));

test("a process's output is read as lines: each break ends one, an empty one is none, \\r\\n ends at its \\r, a last line ends with its stream", { timeout: 10_000 }, async () => {
  const stream = new PassThrough();
  const lines = [];
  const read = eachOutputLine(stream, (head, bytes) => void lines.push([head, bytes]));
  stream.write("one\ntw");
  stream.write(Buffer.from("o é\r\n\n"));
  stream.end("last");
  await read;
  assert.deepEqual(lines, [["one", 3], ["two é", 6], ["last", 4]]);
});

test("a line longer than OUTPUT_HEAD_CHARS keeps its head alone and counts the whole line", { timeout: 10_000 }, async () => {
  const stream = new PassThrough();
  const lines = [];
  const read = eachOutputLine(stream, (head, bytes) => void lines.push([head.length, bytes]));
  stream.end(`${"x".repeat(OUTPUT_HEAD_CHARS + 10)}\nafter\n`);
  await read;
  assert.deepEqual(lines, [[OUTPUT_HEAD_CHARS, OUTPUT_HEAD_CHARS + 10], [5, 5]]);
});

test("while its writer has no room no line is written and the stream is not read, and both go on once there is room", { timeout: 10_000 }, async () => {
  const stream = new PassThrough();
  const lines = [];
  let open;
  let asked = 0;
  const room = () => (++asked === 1 ? new Promise((resolve) => (open = resolve)) : undefined);
  const read = eachOutputLine(stream, (head) => void lines.push(head), room);
  stream.write("a\nb\n");
  await tick();
  await tick();
  stream.write("c\n");
  await tick();
  await tick();
  assert.deepEqual(lines, [], "room is asked before a line is written: the first finds none, and nothing is written");
  assert.equal(stream.readableLength, 2, "what came since waits in the stream, unread");
  open();
  stream.end();
  await read;
  assert.deepEqual(lines, ["a", "b", "c"]);
});

/** Spins the thread for `ms`: a line whose write costs that much (a cut with a run's values held costs tens of us). */
const spin = (ms) => {
  for (const until = performance.now() + ms; performance.now() < until;);
};

test("a chunk of many lines is written in turns: the thread's other work runs between them, and two streams take turns", { timeout: 30_000 }, async () => {
  // 4,000 lines in one chunk each, each line's write 0.1 ms: one turn writes about OUTPUT_TURN_MS of them.
  const order = [];
  let ticks = 0;
  const perTick = new Map();
  const reads = ["A", "B"].map((name) => {
    const stream = new PassThrough({ highWaterMark: 1 << 20 });
    const read = eachOutputLine(stream, () => {
      spin(0.1);
      order.push(name);
      perTick.set(ticks, (perTick.get(ticks) ?? 0) + 1);
    });
    stream.end("x\n".repeat(4_000));
    return read;
  });
  // The thread's other work: a callback each pass, as a claim's renew or another run's channel would be.
  let other = true;
  const pass = () => {
    ticks += 1;
    if (other) setImmediate(pass);
  };
  setImmediate(pass);
  await Promise.all(reads);
  other = false;
  assert.equal(order.length, 8_000, "every line is written");
  const most = Math.max(...perTick.values());
  // A turn is OUTPUT_TURN_MS: at 0.1 ms a line, about 20 lines (a loaded machine's slower lines, fewer). Unturned, a
  // chunk is written whole between two passes: 4,000 lines.
  assert.ok(most <= 10 * (OUTPUT_TURN_MS / 0.1), `at most ${most} lines between two passes of the thread's other work`);
  assert.ok(order.indexOf("B") < order.lastIndexOf("A"), "the second stream is written before the first one is done");
});

test("a run's end does not stop the reading: what it wrote is written once there is room, its last line too", { timeout: 10_000 }, async () => {
  const stream = new PassThrough();
  const ended = new AbortController();
  const lines = [];
  let open;
  let opened = false;
  const shut = new Promise((resolve) => (open = resolve));
  let gone;
  const read = eachOutputLine(stream, (head) => void lines.push(head), () => (opened ? undefined : shut), { signal: ended.signal, letGo: (unread) => (gone = unread) });
  stream.write("before the wait\n");
  await tick();
  stream.write("after the wait\nlast words");
  stream.end();
  ended.abort();
  await tick();
  assert.deepEqual(lines, [], "no room: not even the first line is written");
  opened = true;
  open();
  await read;
  assert.deepEqual(lines, ["before the wait", "after the wait", "last words"]);
  assert.equal(gone, undefined, "nothing is let go");
});

test("a stream still open and quiet after its run's end is let go after END_QUIET_MS, the line it was in the middle of dropped and counted", { timeout: 10_000 + END_QUIET_MS }, async () => {
  const stream = new PassThrough();
  const ended = new AbortController();
  const lines = [];
  let gone;
  const read = eachOutputLine(stream, (head) => void lines.push(head), undefined, { signal: ended.signal, letGo: (unread) => (gone = unread) });
  // The last chunk ends in the middle of a line (a held value's head, its end never written).
  stream.write("a\nsk-held-value-01234");
  await tick();
  ended.abort();
  await read;
  assert.equal(stream.destroyed, true, "let go");
  assert.deepEqual(lines, ["a"], "the line it was in the middle of is dropped, never written as a whole one");
  assert.equal(gone, Buffer.byteLength("sk-held-value-01234"), "and counted as unwritten");
});

test("a stream that gives more than END_READ_BYTES after its run's end is let go, though it never goes quiet", { timeout: 30_000 }, async () => {
  const stream = new PassThrough();
  const ended = new AbortController();
  ended.abort();
  let lines = 0;
  let gone;
  const read = eachOutputLine(stream, () => void (lines += 1), undefined, { signal: ended.signal, letGo: (unread) => (gone = unread) });
  // A process outside the run's tree writes on: a chunk every pass, never ending.
  const chunk = "y\n".repeat(32 * 1024);
  const write = () => {
    if (!stream.destroyed) {
      stream.write(chunk);
      setImmediate(write);
    }
  };
  write();
  await read;
  assert.equal(stream.destroyed, true, "let go");
  assert.ok(gone > 0, `with what it held in hand counted (${gone})`);
  assert.ok(lines * 2 <= END_READ_BYTES, `at most END_READ_BYTES of it written (${lines} lines)`);
});

test("readers that wait on one room each ask again before each line once it comes: together they write at most one line past it", { timeout: 30_000 }, async () => {
  // A writer's room as errRoom gives it: none from LIMIT bytes queued, one wait for every reader, freed when it drains.
  const LIMIT = 1_000;
  const LINE = 100;
  let queued = 0;
  let most = 0;
  let wait;
  let free;
  const room = () => (queued < LIMIT ? undefined : (wait ??= new Promise((resolve) => (free = resolve))));
  const each = (head, bytes) => {
    queued += bytes;
    most = Math.max(most, queued);
  };
  const reads = Array.from({ length: 50 }, () => {
    const stream = new PassThrough({ highWaterMark: 1 << 20 });
    const read = eachOutputLine(stream, each, room);
    stream.end(("x".repeat(LINE - 1) + "\n").repeat(20));
    return read;
  });
  let settled = false;
  void Promise.all(reads).then(() => (settled = true));
  while (!settled) {
    await tick();
    if (wait) {
      // The writer drained: room again, for every reader at once.
      queued = 0;
      wait = undefined;
      free();
    }
  }
  assert.ok(most <= LIMIT - 1 + LINE, `at most ${most} bytes queued: one line past the limit at most`);
});

test("a runner's close waits for every reader to write what it read (outputsWritten), within its bound", { timeout: 10_000 }, async () => {
  assert.equal(await outputsWritten(1_000), true, "no reader: at once");
  const stream = new PassThrough();
  const lines = [];
  let open;
  let opened = false;
  const shut = new Promise((resolve) => (open = resolve));
  const read = eachOutputLine(stream, (head) => void lines.push(head), () => (opened ? undefined : shut));
  stream.end("first\nlast words\n");
  await tick();
  assert.equal(await outputsWritten(50), false, "a reader waiting for room holds it to its bound");
  const written = outputsWritten(5_000);
  opened = true;
  open();
  assert.equal(await written, true, "and it resolves once the reader has written all it read");
  assert.deepEqual(lines, ["first", "last words"]);
  await read;
});
