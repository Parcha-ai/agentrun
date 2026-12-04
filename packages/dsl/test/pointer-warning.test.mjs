// A warning about one part of a workflow, as text: `CODE at <pointer>: <message>`, or `CODE: <message>` for the
// document itself. formatPointerWarning writes it and parsePointerWarning reads it back, so a reader never splits the
// text with a pattern of its own.
import test from 'node:test';
import assert from 'node:assert/strict';
import { formatPointerWarning, parsePointerWarning } from '../dist/index.js';

test('the text reads as before for a pointer with no ":" or "%" in it, and "CODE: message" for the document', () => {
  assert.equal(formatPointerWarning('STATE_PATH_UNPRODUCED', '/root/steps/1', 'root.steps[1] (two): interpolates {answer}'), 'STATE_PATH_UNPRODUCED at /root/steps/1: root.steps[1] (two): interpolates {answer}');
  assert.equal(formatPointerWarning('STATE_PATH_EXCLUDED', '', 'output: never emits y'), 'STATE_PATH_EXCLUDED: output: never emits y');
  assert.equal(formatPointerWarning('STATE_PATH_UNPRODUCED', '/root/branches/a~1b/body', 'm'), 'STATE_PATH_UNPRODUCED at /root/branches/a~1b/body: m');
});

test('every code, pointer and message round-trips, a pointer holding ": ", "%", " at " or a line break among them', () => {
  const pointers = ['', '/root', '/root/steps/0', '/root/branches/a: b/body', '/root/branches/x:y/body', '/50%', '/%3A', '/%253A', '/ at /', '/a\n: b', '/~0~1', '/:'];
  const messages = ['', 'x', 'root.steps[1].branches.a: b (x): interpolates {nowhere}', 'a: b: c', 'line\nbreak', ' at /root: y'];
  for (const code of ['STATE_PATH_UNPRODUCED', 'STATE_PATH_EXCLUDED', 'X', 'A1_B']) for (const pointer of pointers) for (const message of messages) {
    const text = formatPointerWarning(code, pointer, message);
    assert.deepEqual(parsePointerWarning(text), { code, pointer, message }, JSON.stringify(text));
  }
});
