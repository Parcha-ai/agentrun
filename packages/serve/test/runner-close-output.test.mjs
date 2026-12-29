// A runner's close writes a run's output still being read before it flushes its lines and its caller exits
// (output-lines.ts outputsWritten, runner/beside.ts close): a run's last stdout or stderr lines are not lost with it.
import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import { test } from "node:test";
import { serve } from "./support.mjs";

const { runnerBeside } = await import("../dist/runner/beside.js");
const { eachOutputLine } = await import("../dist/runner/output-lines.js");
const { LINES_FLUSH_MS } = await import("../dist/line-out.js");

test("a runner beside a server, at its close, waits for a run's output still being read to be written", { timeout: 60_000 }, async (t) => {
  const server = await serve(t, { faux: undefined, runner: false, harnesses: false });
  const runner = await runnerBeside(server.data, { drainMs: 100 });
  // A run's output whose writer has no room yet: its first line is written, the rest waits.
  const stream = new PassThrough();
  const lines = [];
  let open;
  let opened = false;
  const shut = new Promise((resolve) => (open = resolve));
  const read = eachOutputLine(stream, (head) => void lines.push(head), () => (opened ? undefined : shut));
  stream.end("first\nlast words\n");
  await new Promise((resolve) => setImmediate(resolve));
  let atClose;
  const closing = runner.close().then(() => (atClose = [...lines]));
  // Room comes within the close's bound for it: the close waits for the reader, so it ends with every line written.
  // (A close that did not wait would, on a machine quick enough, end first, with the first line alone.)
  const opening = setTimeout(() => {
    opened = true;
    open();
  }, LINES_FLUSH_MS * 0.75);
  await closing;
  clearTimeout(opening);
  opened = true;
  open();
  await read;
  assert.deepEqual(atClose, ["first", "last words"]);
});
