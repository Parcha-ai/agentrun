import assert from "node:assert/strict";
import test from "node:test";
import { wholeLines } from "./support.mjs";

test("wholeLines returns nonempty log records through the last newline", () => {
  const first = '{"id":1}';
  const second = '{"id":2}';
  const text = `${first}\n\n${second}\n`;
  assert.deepEqual(wholeLines(`${text}{"id":`), [first, second]);
  assert.deepEqual(wholeLines(text), [first, second]);
  assert.deepEqual(wholeLines(first), []);
});
