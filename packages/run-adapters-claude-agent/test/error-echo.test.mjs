// A turn the Claude CLI ended on its own error (an input over the window it allows the model: "Prompt is too long",
// before any request is sent) says that error as an answer first, then ends with a result whose words are the same. Those
// words are the turn's error, never a message the model said: a model message with no request booked reads as the model
// at work, so the run's cost would read unknown where nothing was spent. Only that exact echo goes. What the model said
// before it stays, and so does any answer whose words are not the result's.
import assert from 'node:assert/strict';
import { test } from 'node:test';

const { TranscriptBuilder, withoutEcho } = await import('../dist/transcript.js');

const TOO_LONG = 'Prompt is too long';

/** The entries a turn of `messages` writes (its transcript's `message` sink), ending it at its result. */
function turn(messages) {
  const written = [];
  const builder = new TranscriptBuilder({ message: (entry) => written.push(entry), live() {} });
  let end;
  for (const m of messages) end = builder.observe(m) ?? end;
  builder.endTurn(end);
  return { written, end };
}
const answer = (id, text) => ({ type: 'assistant', message: { id, model: '<synthetic>', content: [{ type: 'text', text }] } });
const failed = (result) => ({ type: 'result', subtype: 'success', is_error: true, result, session_id: 's' });

test('a turn the CLI ended on its own error writes no model message for the echo: only the failed turn, in its words', () => {
  const { written, end } = turn([answer('m1', TOO_LONG), failed(TOO_LONG)]);
  assert.deepEqual(end && [end.status, end.error], ['failed', TOO_LONG]);
  assert.deepEqual(written, [{ type: 'turn', status: 'failed', error: TOO_LONG }], 'the error once, on the turn; no message');
});

test('what the model said before the echo stays its message; only the echoed block goes', () => {
  const { written } = turn([answer('m1', 'Reading the files now.'), answer('m2', TOO_LONG), failed(TOO_LONG)]);
  assert.deepEqual(written, [
    { type: 'message', role: 'assistant', text: 'Reading the files now.' },
    { type: 'turn', status: 'failed', error: TOO_LONG },
  ]);
});

test('an answer whose words are not the error result\'s stays, and a completed turn keeps its answer whatever its result says', () => {
  const other = turn([answer('m1', 'Here is what I found.'), failed('API Error: 529 Overloaded')]);
  assert.deepEqual(other.written[0], { type: 'message', role: 'assistant', text: 'Here is what I found.' });
  const done = turn([answer('m1', TOO_LONG), { type: 'result', subtype: 'success', is_error: false, result: TOO_LONG, session_id: 's' }]);
  assert.deepEqual(done.written[0], { type: 'message', role: 'assistant', text: TOO_LONG }, 'a completed turn: the model said it');
});

test('withoutEcho drops only an exact last block: never a near match, never text that merely ends with the words', () => {
  assert.equal(withoutEcho(TOO_LONG, TOO_LONG), '');
  assert.equal(withoutEcho(`a\n\n${TOO_LONG}`, TOO_LONG), 'a');
  assert.equal(withoutEcho(`${TOO_LONG}.`, TOO_LONG), `${TOO_LONG}.`);
  assert.equal(withoutEcho(`The CLI said: ${TOO_LONG}`, TOO_LONG), `The CLI said: ${TOO_LONG}`);
  assert.equal(withoutEcho(` ${TOO_LONG}`, TOO_LONG), ` ${TOO_LONG}`);
  assert.equal(withoutEcho('', TOO_LONG), '');
});
