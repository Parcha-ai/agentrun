// fakeEvents on a file the test writes: only lines ended by a newline are read.
import assert from 'node:assert/strict';
import { appendFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { fakeEvents, scratch } from './helpers.mjs';

test('a last line without its newline is left for the next read', () => {
  const countFile = join(scratch(), 'events.jsonl');
  const third = '{"type":"prompt","n":3}\n';
  writeFileSync(countFile, `{"type":"start","n":1}\n{"type":"new","n":2}\n${third.slice(0, 12)}`);
  assert.deepEqual(fakeEvents({ countFile }), [{ type: 'start', n: 1 }, { type: 'new', n: 2 }]);
  appendFileSync(countFile, third.slice(12));
  assert.deepEqual(fakeEvents({ countFile }), [{ type: 'start', n: 1 }, { type: 'new', n: 2 }, { type: 'prompt', n: 3 }]);
});

test('a broken line that ends with a newline throws', () => {
  const countFile = join(scratch(), 'events.jsonl');
  writeFileSync(countFile, '{"type":"start"}\n{"type":"ne\n');
  assert.throws(() => fakeEvents({ countFile }), SyntaxError);
});

test('no file is an empty list', () => {
  assert.deepEqual(fakeEvents({ countFile: join(scratch(), 'events.jsonl') }), []);
});
