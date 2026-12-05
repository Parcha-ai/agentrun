// The o200k_base vocabulary is parsed a slice at a time, the event loop let run between slices: read while a session
// starts (o200kLoad at its model proxy's start), its parse (hundreds of milliseconds of one thread) never holds up the
// session's own work for longer than a slice. Its own process: the vocabulary is read once a process, so this file
// watches the read (fs/promises' readFile, before the kernel is imported) to tell the parse from the read.
import assert from 'node:assert/strict';
import { createRequire, syncBuiltinESMExports } from 'node:module';
import { test } from 'node:test';

const require = createRequire(import.meta.url);
const fsp = require('node:fs/promises');
const realReadFile = fsp.readFile;
let readDone = false;
fsp.readFile = (path, ...rest) => {
  const read = realReadFile(path, ...rest);
  return String(path).endsWith('o200k_base.tiktoken') ? read.then((text) => { readDone = true; return text; }) : read;
};
syncBuiltinESMExports();

const { o200kTokens } = await import('@parcha/agentrun-kernel/host');

test("the vocabulary's parse lets the event loop run between its slices, and counts as before", async () => {
  let turns = 0;
  let done = false;
  const turn = () => {
    if (done) return;
    if (readDone) turns += 1;
    setImmediate(turn);
  };
  setImmediate(turn);
  const tokens = await o200kTokens('hello world');
  done = true;
  assert.equal(tokens, 2);
  assert.ok(turns >= 10, `the event loop turned ${turns} times while the vocabulary was parsed`);
  assert.equal(await o200kTokens(' the and for was'), 4);
});
