// A turn the Claude CLI ended on a failed API request says the request's HTTP status in its error, in the CLI's own
// envelope (`API Error: <status> …`), read from its result's api_error_status: the CLI words a 404 for the model as
// "There's an issue with the selected model (…)", with no status, so a reader of the error could not tell the model's
// provider failed the turn. Words that carry the envelope already, and a turn with no such status, are kept as they came.
import assert from 'node:assert/strict';
import { test } from 'node:test';

const { TranscriptBuilder, withApiStatus } = await import('../dist/transcript.js');

const NOT_SERVED = "There's an issue with the selected model (fireworks/glm-5.2). It may not exist or you may not have access to it.";

test('a failed turn its result gives an API status for says the status in the CLI envelope, before the CLI words', () => {
  const sink = { message() {}, live() {} };
  const end = new TranscriptBuilder(sink).observe({ type: 'result', subtype: 'success', is_error: true, result: NOT_SERVED, api_error_status: 404, session_id: 's' });
  assert.equal(end?.status, 'failed');
  assert.equal(end?.error, `API Error: 404 ${NOT_SERVED}`);
});

test('words that carry a status already, a status that is no failure, and a turn with none are kept as they came', () => {
  assert.equal(withApiStatus('Failed to authenticate. API Error: 401 User not found', 401), 'Failed to authenticate. API Error: 401 User not found');
  assert.equal(withApiStatus('API Error: 529 Overloaded', 529), 'API Error: 529 Overloaded');
  assert.equal(withApiStatus(NOT_SERVED, undefined), NOT_SERVED);
  assert.equal(withApiStatus(NOT_SERVED, null), NOT_SERVED);
  assert.equal(withApiStatus(NOT_SERVED, 200), NOT_SERVED);
  assert.equal(withApiStatus(NOT_SERVED, '404'), NOT_SERVED);
});

test('a completed turn carries no error, whatever its result says of a status', () => {
  const sink = { message() {}, live() {} };
  const end = new TranscriptBuilder(sink).observe({ type: 'result', subtype: 'success', is_error: false, result: 'done', api_error_status: 404, session_id: 's' });
  assert.equal(end?.status, 'completed');
  assert.equal(end?.error, undefined);
});
