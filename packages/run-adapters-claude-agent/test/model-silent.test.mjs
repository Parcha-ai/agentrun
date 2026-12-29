// The model gives no answer: the Claude CLI asks again by itself for about three minutes, saying so only in its stream
// (`api_retry`). A joined terminal and the run are told once; an answer that broke off before its end is marked as one.
// The waits run on the real CLI against a local fake provider, and recorded SDK message shapes go into the
// TranscriptBuilder: no network.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import { memorySessionStore } from '@parcha/agentrun-kernel/testing';
import { claudeAgentAdapter, verifyClaudeAgent } from '@parcha/agentrun-harness-claude';
import { fakeAnthropic } from '@parcha/agentrun-harness-claude/testing';
import * as harness from '../dist/harness.js';
import { TranscriptBuilder } from '../dist/transcript.js';

const required = process.env.AGENTRUN_CLAUDE_AGENT_REQUIRE_BINARY === '1';
let problem;
try { verifyClaudeAgent({}); } catch (error) { problem = `${error.name}: ${error.message}`; }
const options = { skip: problem && !required ? problem : false, timeout: 120_000 };

const BROKE_OFF = 'The answer above broke off before its end. The model was asked again.';
const NO_ANSWER = /^The model gives no answer right now/;
const DOWN = { error: { status: 503, type: 'api_error', message: 'PROVIDER-OWN-WORDS' } };

/** A session with a joined screen whose provider answers 503 to its first `failures` requests of the turn, then well. */
async function session(t, failures) {
  const root = mkdtempSync(join(tmpdir(), 'agentrun-claude-silent-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const seen = { asked: 0, waiters: [] };
  const provider = await fakeAnthropic({ reply: () => {
    seen.asked += 1;
    for (const one of seen.waiters) if (seen.asked === one.at) one.resolve();
    return seen.asked <= failures ? DOWN : { text: 'THE-ANSWER' };
  } });
  t.after(() => provider.close());
  const store = memorySessionStore(), events = [], frames = [];
  const adapter = claudeAgentAdapter({ model: 'claude-opus-5-6', provider: { origin: provider.url, credential: () => 'provider-secret' }, sessionsDir: root, attach: true });
  const opened = await adapter.open({ key: 'step:silent', label: 'silent', system: ['Answer briefly.'], tools: [], context: 'fresh' }, { store, writer: await store.open('step:silent'), models: { beforeRequest: async () => {}, afterRequest: async () => {} }, signal: new AbortController().signal, onEvent: (event) => events.push(event) });
  t.after(() => opened.close());
  opened.attach({ send: (frame) => void frames.push(frame) }, { submit: async () => {}, interrupt: async () => {} });
  return {
    opened,
    seen,
    /** Resolves as the provider gets its `at`-th request. */
    request: (at) => new Promise((resolve) => seen.waiters.push({ at, resolve })),
    answer: () => events.filter((event) => event.type === 'text').map((event) => event.delta).join(''),
    notices: () => events.filter((event) => event.type === 'notice').map((event) => event.text),
    screen: () => frames.map((frame) => frame.message).filter((message) => message?.subtype === 'informational').map((message) => message.content),
  };
}

describe('real CLI', { concurrency: 3 }, () => {
  test('the provider answers 503 four times, then well: one line on the screen and one notice, and the answer as ever', options, async (t) => {
    const s = await session(t, 4);
    await s.opened.send('Say the answer.');
    assert.deepEqual(await s.opened.turnEnd(), { status: 'completed' });
    assert.equal(s.answer(), 'THE-ANSWER');
    assert.equal(s.notices().length, 1, JSON.stringify(s.notices()));
    assert.match(s.notices()[0], NO_ANSWER);
    assert.match(s.notices()[0], /\(error 503\).*up to 7 more times\.$/);
    assert.doesNotMatch(s.notices()[0], /PROVIDER-OWN-WORDS/);
    assert.deepEqual(s.screen(), s.notices());
  });

  test('503 three times, then well: no line', options, async (t) => {
    const s = await session(t, 3);
    await s.opened.send('Say the answer.');
    assert.deepEqual(await s.opened.turnEnd(), { status: 'completed' });
    assert.equal(s.answer(), 'THE-ANSWER');
    assert.deepEqual([s.notices(), s.screen()], [[], []]);
  });

  test('a stop during a wait ends the turn, and nothing is said after it', options, async (t) => {
    const s = await session(t, Infinity);
    const third = s.request(3);
    await s.opened.send('Say the answer.');
    const ended = s.opened.turnEnd();
    await third;
    await s.opened.interrupt();
    assert.equal((await ended).status, 'interrupted');
    // Past when the fourth try's wait would have been said.
    await new Promise((resolve) => setTimeout(resolve, 6_000));
    assert.deepEqual([s.notices(), s.screen()], [[], []]);
  });
});

test('the words name the error, or a lost connection, and the tries left', () => {
  assert.equal(harness.modelSilent(503, 10), 'The model gives no answer right now (error 503). The agent asks again by itself, up to 7 more times.');
  assert.equal(harness.modelSilent(null, 10), 'The model gives no answer right now (the connection was lost). The agent asks again by itself, up to 7 more times.');
});

function builder() {
  const live = [];
  const b = new TranscriptBuilder({ message: () => {}, live: (event) => live.push(event) });
  return { b, live };
}
const event = (ev) => ({ type: 'stream_event', parent_tool_use_id: null, event: ev });
const start = (id) => event({ type: 'message_start', message: { id, role: 'assistant', content: [] } });
const delta = (text) => event({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } });
const assistant = (id, block, model) => ({ type: 'assistant', parent_tool_use_id: null, message: { id, role: 'assistant', content: [block], ...(model ? { model } : {}) } });
const text = (value) => ({ type: 'text', text: value });
const result = { type: 'result', subtype: 'success', is_error: false, result: 'done', session_id: 's', queued_turn_count: 0 };
const notice = { type: 'notice', text: BROKE_OFF };
const notices = (live) => live.filter((one) => one.type === 'notice');

test('a streamed text, then a new message and a full answer: one notice between the two texts', () => {
  const { b, live } = builder();
  for (const m of [start('a'), delta('Let me'), start('b'), delta('Let me see.'), assistant('b', text('Let me see.'))]) b.observe(m);
  b.endTurn(b.observe(result));
  assert.deepEqual(live, [{ type: 'text', delta: 'Let me' }, { type: 'text_end' }, notice, { type: 'text', delta: 'Let me see.' }]);
});

test('a streamed text, then a new message that starts and comes whole: the first text ends once, one notice', () => {
  const { b, live } = builder();
  for (const m of [start('a'), delta('Let me'), start('b'), assistant('b', text('Let me see.'))]) b.observe(m);
  b.endTurn(b.observe(result));
  assert.deepEqual(live, [{ type: 'text', delta: 'Let me' }, { type: 'text_end' }, notice, { type: 'text', delta: 'Let me see.' }]);
});

test('a streamed text, then a whole message of another text: one notice', () => {
  const { b, live } = builder();
  for (const m of [start('a'), delta('Let me'), assistant('b', text('done'))]) b.observe(m);
  b.endTurn(b.observe(result));
  assert.deepEqual(live, [{ type: 'text', delta: 'Let me' }, { type: 'text_end' }, notice, { type: 'text', delta: 'done' }]);
});

test("words the CLI made itself after a broken answer are no new try: no notice", () => {
  const { b, live } = builder();
  for (const m of [start('a'), delta('Let me'), assistant('c', text('The CLI says so.'), '<synthetic>')]) b.observe(m);
  b.endTurn(b.observe({ ...result, is_error: true, result: 'another error' }));
  assert.deepEqual(notices(live), []);
});

test('a text streamed whole, then a call, then the next message: no notice', () => {
  const { b, live } = builder();
  for (const m of [start('a'), delta('I look.'), assistant('a', text('I look.')), assistant('a', { type: 'tool_use', id: 't1', name: 'mcp__hands__read', input: {} }), start('b'), delta('Done.'), assistant('b', text('Done.'))]) b.observe(m);
  b.endTurn(b.observe(result));
  assert.deepEqual(notices(live), []);
});

test('a turn stopped in the middle of a text, then the next turn: no notice', () => {
  const { b, live } = builder();
  for (const m of [start('a'), delta('Let me')]) b.observe(m);
  b.endTurn({ status: 'interrupted' });
  for (const m of [start('b'), delta('Done.'), assistant('b', text('Done.'))]) b.observe(m);
  b.endTurn(b.observe(result));
  assert.deepEqual(notices(live), []);
});

test('a whole message that begins with the stalled text: no notice, the text is said once', () => {
  const { b, live } = builder();
  for (const m of [start('a'), delta('The ans'), assistant('b', text('The answer.'))]) b.observe(m);
  b.endTurn(b.observe(result));
  assert.deepEqual(live, [{ type: 'text', delta: 'The ans' }, { type: 'text', delta: 'wer.' }]);
});

test('an answer cut at the output limit, then gone on with: no notice', () => {
  const cut = event({ type: 'message_delta', delta: { stop_reason: 'max_tokens' } });
  const streamed = builder();
  for (const m of [start('a'), delta('Half'), cut, start('b'), delta('More.'), assistant('b', text('More.'))]) streamed.b.observe(m);
  assert.deepEqual(notices(streamed.live), []);
  const whole = builder();
  for (const m of [start('a'), delta('Half'), cut, assistant('b', text('More.'))]) whole.b.observe(m);
  assert.deepEqual(notices(whole.live), []);
});
