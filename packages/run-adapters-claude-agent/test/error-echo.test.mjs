// A turn the Claude CLI ended on its own error (an input over the window it allows the model: "Prompt is too long",
// before any request is sent) says that error as an answer it made itself first (model `<synthetic>`), then ends with a
// result whose words are the same. Those words are the turn's error, never a message the model said: not in the
// transcript, and not on the live stream, whose text the host journals as the model's message. A model message with no
// request booked reads as the model at work, so the run's cost would read unknown where nothing was spent. Only that exact
// echo goes. What was said before it stays, and so does any answer whose words are not the result's, or that the model
// said itself. Recorded SDK message shapes into the TranscriptBuilder, and one turn through the adapter on the scripted
// Agent SDK (./testing): no key, no network, no Claude Agent CLI.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { memorySessionStore } from '@parcha/agentrun-kernel/testing';
import { claudeAgentAdapter } from '@parcha/agentrun-harness-claude';
import { fakeAnthropic, fakeSdk } from '@parcha/agentrun-harness-claude/testing';

const { TranscriptBuilder, echoes } = await import('../dist/transcript.js');

process.env.AGENTRUN_CLAUDE_AGENT_STANDIN = '1';
const ROOT = mkdtempSync(join(tmpdir(), 'agentrun-claude-echo-'));
after(() => rmSync(ROOT, { recursive: true, force: true }));

const TOO_LONG = 'Prompt is too long';

/** The entries a turn of `messages` writes (its transcript's `message` sink) and what it says live, ended at its result. */
function turn(messages) {
  const written = [];
  const live = [];
  const builder = new TranscriptBuilder({ message: (entry) => written.push(entry), live: (event) => live.push(event) });
  let end;
  for (const m of messages) end = builder.observe(m) ?? end;
  builder.endTurn(end);
  return { written, live, end };
}
/** An answer the CLI made itself, as it hands its own error. */
const cli = (id, text) => ({ type: 'assistant', message: { id, model: '<synthetic>', content: [{ type: 'text', text }] } });
/** An answer the model said. */
const model = (id, text) => ({ type: 'assistant', message: { id, model: 'claude-test', content: [{ type: 'text', text }] } });
const call = (id) => ({ type: 'assistant', message: { id: 'm_call', model: 'claude-test', content: [{ type: 'tool_use', id, name: 'Read', input: {} }] } });
const failed = (result) => ({ type: 'result', subtype: 'success', is_error: true, result, session_id: 's' });
const completed = (result) => ({ type: 'result', subtype: 'success', is_error: false, result, session_id: 's' });
const texts = (live) => live.filter((event) => event.type === 'text').map((event) => event.delta);

test('a turn the CLI ended on its own error says nothing of the echo, live or written: only the failed turn, in its words', () => {
  const { written, live, end } = turn([cli('m1', TOO_LONG), failed(TOO_LONG)]);
  assert.deepEqual(end && [end.status, end.error], ['failed', TOO_LONG]);
  assert.deepEqual(written, [{ type: 'turn', status: 'failed', error: TOO_LONG }], 'the error once, on the turn; no message');
  assert.deepEqual(live, [], 'nothing on the live stream, which the host journals as the model\'s message');
  const taken = turn([cli('m1', TOO_LONG), { type: 'command_lifecycle', command_uuid: 'u1', state: 'started' }, failed(TOO_LONG)]);
  assert.deepEqual([taken.written, taken.live], [written, live], 'the same where the CLI says between the two that it took a message');
});

test('what was said before the echo stays, live and written; only the echoed block goes', () => {
  const { written, live } = turn([model('m1', 'Reading the files now.'), cli('m2', TOO_LONG), failed(TOO_LONG)]);
  assert.deepEqual(texts(live), ['Reading the files now.']);
  assert.deepEqual(written, [
    { type: 'message', role: 'assistant', text: 'Reading the files now.' },
    { type: 'turn', status: 'failed', error: TOO_LONG },
  ]);
});

test('an answer the CLI made itself is said as before when it is no echo: other words, a completed turn, or more to come', () => {
  const other = turn([cli('m1', 'Here is what I found.'), failed('API Error: 529 Overloaded')]);
  assert.deepEqual(texts(other.live), ['Here is what I found.']);
  assert.deepEqual(other.written[0], { type: 'message', role: 'assistant', text: 'Here is what I found.' });
  const done = turn([cli('m1', TOO_LONG), completed(TOO_LONG)]);
  assert.deepEqual(texts(done.live), [TOO_LONG], 'a completed turn: it stays');
  assert.deepEqual(done.written[0], { type: 'message', role: 'assistant', text: TOO_LONG });
  // One followed by a call is said before the call, in order.
  const then = turn([cli('m1', 'Interrupted.'), call('toolu_1'), failed(TOO_LONG)]);
  assert.deepEqual(texts(then.live), ['Interrupted.']);
  assert.equal(then.live[0]?.type, 'text', 'said first, before anything of the call');
});

test('a turn the drive stops before its result writes no answer the CLI made itself: it is told as a notice, marked when it reports an error', () => {
  const written = [];
  const live = [];
  const builder = new TranscriptBuilder({ message: (entry) => written.push(entry), live: (event) => live.push(event) });
  builder.observe(cli('m1', 'No response requested.'));
  builder.observe({ ...cli('m2', TOO_LONG), error: 'unknown' });
  builder.endTurn({ status: 'interrupted' });
  assert.deepEqual(live, [{ type: 'notice', text: 'No response requested.' }, { type: 'notice', text: TOO_LONG, error: true }]);
  assert.deepEqual(written, [{ type: 'turn', status: 'interrupted' }]);
});

test('an answer the model said is its own, even in the error\'s words', () => {
  const { written, live } = turn([model('m1', TOO_LONG), failed(TOO_LONG)]);
  assert.deepEqual(texts(live), [TOO_LONG]);
  assert.deepEqual(written[0], { type: 'message', role: 'assistant', text: TOO_LONG });
});

test('echoes is the exact words alone: never a near match, never text that merely holds them', () => {
  assert.equal(echoes(TOO_LONG, TOO_LONG), true);
  assert.equal(echoes(`${TOO_LONG}.`, TOO_LONG), false);
  assert.equal(echoes(`The CLI said: ${TOO_LONG}`, TOO_LONG), false);
  assert.equal(echoes(` ${TOO_LONG}`, TOO_LONG), false);
  assert.equal(echoes('Prompt is too', TOO_LONG), false, 'the start of the words is not the words');
  assert.equal(echoes('', ''), false);
  assert.equal(echoes(TOO_LONG, undefined), false);
});

test('through the adapter: a turn the CLI refused itself says nothing to the host, and ends failed in the CLI\'s words', { timeout: 60_000 }, async (t) => {
  const provider = await fakeAnthropic({ reply: () => ({ text: 'ok' }) });
  t.after(() => provider.close());
  const adapter = claudeAgentAdapter({
    model: 'claude-test',
    provider: { origin: provider.url, credential: () => 'provider-secret' },
    price: () => 0,
    standIn: { command: process.execPath },
    sdk: fakeSdk({ script: [`refuse-local ${TOO_LONG}`] }),
  });
  const store = memorySessionStore();
  const events = [];
  const io = { writer: await store.open('s1'), models: { beforeRequest: async () => ({ turn: 0 }), afterRequest: async () => {} }, signal: new AbortController().signal, dir: mkdtempSync(join(ROOT, 't-')), onEvent: (event) => events.push(event) };
  const session = await adapter.open({ key: 's1', label: 'root', system: [], tools: [], context: 'fresh' }, io);
  let end;
  try {
    await session.send('Read the whole repository.');
    end = await session.turnEnd();
  } finally {
    await session.close();
  }
  assert.equal(end.status, 'failed');
  assert.match(String(end.error), /Prompt is too long/);
  assert.deepEqual(events.filter((event) => event.type === 'text' || event.type === 'text_end'), [], 'no text: the host journals no model message');
  assert.equal(events.some((event) => event.type === 'turn_end' && event.status === 'failed'), true);
});
