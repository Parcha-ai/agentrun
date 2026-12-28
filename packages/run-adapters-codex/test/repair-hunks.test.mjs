// What the repair of a cut-off call tells Codex's model from the record (harness.ts repairOutput): an edit's hunks are a
// person's display alone, and never in it.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { repairOutput } from '../dist/harness.js';

test("a recorded edit is told as its text alone, as before its hunks were kept", () => {
  const output = { text: 'Successfully replaced 1 block(s) in a.ts.', hunks: [{ oldStart: 1, oldLines: 1, newStart: 1, newLines: 1, lines: ['-a', '+b'] }] };
  const state = { effects: new Map([['tool:c1', { key: 'tool:c1', name: 'tool.edit', status: 'completed', output }]]), submissions: [], effectOrder: [] };
  assert.equal(repairOutput(state, { callId: 'c1', name: 'edit' }), output.text);
});
