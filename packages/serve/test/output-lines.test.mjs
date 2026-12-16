// A run's process's stdout and stderr, read by its runner as lines (runner/output-lines.ts): each line to its writer as
// its head and its size, and the reading paused while the writer has no room, so the process's writes wait in its pipe.
import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import { test } from "node:test";

const { eachOutputLine, OUTPUT_HEAD_CHARS } = await import("../dist/runner/output-lines.js");

const tick = () => new Promise((resolve) => setImmediate(resolve));

test("a process's output is read as lines: each break ends one, an empty one is none, \\r\\n ends at its \\r, a last line ends with its stream", async () => {
  const stream = new PassThrough();
  const lines = [];
  const read = eachOutputLine(stream, (head, bytes) => void lines.push([head, bytes]));
  stream.write("one\ntw");
  stream.write(Buffer.from("o é\r\n\n"));
  stream.end("last");
  await read;
  assert.deepEqual(lines, [["one", 3], ["two é", 6], ["last", 4]]);
});

test("a line longer than OUTPUT_HEAD_CHARS keeps its head alone and counts the whole line", async () => {
  const stream = new PassThrough();
  const lines = [];
  const read = eachOutputLine(stream, (head, bytes) => void lines.push([head.length, bytes]));
  stream.end(`${"x".repeat(OUTPUT_HEAD_CHARS + 10)}\nafter\n`);
  await read;
  assert.deepEqual(lines, [[OUTPUT_HEAD_CHARS, OUTPUT_HEAD_CHARS + 10], [5, 5]]);
});

test("while its writer has no room the reading is paused, and it goes on once there is room", async () => {
  const stream = new PassThrough();
  const lines = [];
  let open;
  let asked = 0;
  const room = () => (++asked === 1 ? new Promise((resolve) => (open = resolve)) : undefined);
  const read = eachOutputLine(stream, (head) => void lines.push(head), room);
  stream.write("a\nb\n");
  await tick();
  stream.write("c\n");
  await tick();
  assert.deepEqual(lines, ["a", "b"], "nothing more is read while there is no room");
  assert.equal(stream.isPaused(), true);
  open();
  await tick();
  assert.deepEqual(lines, ["a", "b", "c"]);
  stream.end();
  await read;
});
