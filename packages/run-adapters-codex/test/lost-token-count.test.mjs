// Codex writes an answer's token count once the answer's calls are over. A process that ends before that leaves the
// rollout without it, and the harness adds it from Codex's own usage record before the thread is resumed (transcript.ts
// lostTokenCount). The whole path, on the real Codex: summary-window.test.mjs.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { lostTokenCount } from '../dist/transcript.js';

const usage = (input) => ({ input_tokens: input, cached_input_tokens: 0, output_tokens: 200, reasoning_output_tokens: 0, total_tokens: input + 200 });
const line = (ordinal, type, payload) => JSON.stringify({ timestamp: '2026-01-01T00:00:00.000Z', ordinal, type, payload });
const record = (ordinal, input) => line(ordinal, 'token_usage_record', { usage: usage(input), thread_token_usage: usage(input + 5_000) });
const count = (ordinal) => line(ordinal, 'event_msg', { type: 'token_count', info: {} });
const call = (ordinal) => line(ordinal, 'response_item', { type: 'function_call', call_id: `c${ordinal}`, name: 'read', arguments: '{}' });

test('an answer whose count never came gets it from its usage record, numbered after the last line', () => {
  const added = JSON.parse(lostTokenCount([line(0, 'session_meta', {}), record(1, 100), count(2), call(3), record(4, 90_000), call(5)], 0));
  assert.deepEqual([added.type, added.ordinal, added.payload.type], ['event_msg', 6, 'token_count']);
  assert.deepEqual(added.payload.info.last_token_usage, usage(90_000));
  assert.deepEqual(added.payload.info.total_token_usage, usage(95_000));
});

test('nothing is added after a count or a summary, or with no record to take it from', () => {
  assert.equal(lostTokenCount([record(0, 90_000), count(1), call(2)]), undefined);
  assert.equal(lostTokenCount([record(0, 90_000), line(1, 'compacted', { message: 'summary' })]), undefined);
  assert.equal(lostTokenCount([line(0, 'session_meta', {}), call(1)]), undefined);
  // The words in a message are no line of Codex's own.
  assert.equal(lostTokenCount([record(0, 90_000), count(1), line(2, 'response_item', { type: 'message', text: '"token_usage_record"' })]), undefined);
});
