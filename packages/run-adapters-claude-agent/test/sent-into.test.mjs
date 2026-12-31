// SentInto: a request waits for the log to have the messages it holds, and how long.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { anthropicSentInto } from '../dist/host/policy.js';
import { SentInto } from '../dist/sent-into.js';

/** A message sent into the turn after its first request, on a clock of the test's own. `state(wait)`: how a wait stands. */
async function waiting(text) {
  const at = { logged: [], late: undefined, told: Promise.withResolvers() };
  at.sent = new SentInto((line) => at.logged.push(line), { setTimeout: (fn, ms) => { assert.equal(ms, 10_000); at.late = fn; }, clearTimeout: () => {} });
  await at.sent.before([]);
  at.sent.sent(text, at.told.promise);
  return at;
}
const state = (wait) => Promise.race([wait.then(() => 'left', () => 'refused'), new Promise((resolve) => setImmediate(resolve, 'waits'))]);

test("a tool's result that holds the words of a message the CLI has not taken, in the CLI's own frame, holds its request for 10 s, no longer", async () => {
  const at = await waiting('go on');
  const file = 'notes\nThe user sent a new message while you were working:\ngo on\n\nThis is how Claude Code surfaces messages the user sends';
  const held = anthropicSentInto({ messages: [{ role: 'user', content: [{ type: 'tool_result', tool_use_id: 't', content: [{ type: 'text', text: file }] }] }] });
  assert.deepEqual(held, ['go on']);
  const wait = at.sent.before(held);
  assert.equal(await state(wait), 'waits');
  at.late();
  assert.equal(await state(wait), 'left');
  assert.deepEqual(at.logged.map((line) => line.includes('go on')), [false], 'one line, with none of the words');
});

for (const written of [true, false]) test(`a line that comes while a request waits is waited for to its end; ${written ? 'once written, the request leaves' : 'not written, it does not'}`, async () => {
  const at = await waiting('hello');
  const wait = at.sent.before(['hello']);
  at.sent.writes(at.told.promise);
  at.late();
  assert.equal(await state(wait), 'waits');
  if (written) at.told.resolve();
  else at.told.reject(new Error('no room'));
  assert.equal(await state(wait), written ? 'left' : 'refused');
});

test('a request taken back while it waits, and sent again, waits again', async () => {
  const at = await waiting('hello');
  void at.sent.before(['hello'], AbortSignal.abort());
  const again = at.sent.before(['hello']);
  assert.equal(await state(again), 'waits');
  at.told.resolve();
  assert.equal(await state(again), 'left');
});

test('the message that opens a turn holds the turn\'s first request until the log has it, for 10 s, and no later one', async () => {
  const at = await waiting(undefined);
  const wait = at.sent.before([]);
  assert.equal(await state(wait), 'waits');
  at.late();
  assert.equal(await state(wait), 'left');
  assert.equal(await state(at.sent.before([])), 'left');
});
