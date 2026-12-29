// The words a turn ends in when the connection to its model broke off at every try, and how the facts read them: the
// actual pinned CLI, its model a scripted local server. The CLI waits minutes over its tries, so it starts with fewer.
// No provider credentials, external network or paid request.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { claudeAgentAdapter } from '@parcha/agentrun-harness-claude';
import { memorySessionStore } from '@parcha/agentrun-kernel/testing';
import { findClaudeExecutable } from '../dist/binary.js';
import { facts } from '../dist/facts.js';

const skip = findClaudeExecutable() ? false : 'Claude Code is not installed';
const LOST = 'API Error: Connection to the API was lost (ECONNRESET). This is usually temporary — try again.';
const usage = { input_tokens: 10, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 12 };
const refused = (status, message) => (res) => res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify({ type: 'error', error: { type: 'invalid_request_error', message } }));
const answer = (text, { cut = false, stop = 'end_turn' } = {}) => (res, body) => {
  const say = (type, more) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...more })}\n\n`);
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  say('message_start', { message: { id: 'msg_1', type: 'message', role: 'assistant', model: body.model, content: [], stop_reason: null, stop_sequence: null, usage } });
  say('content_block_start', { index: 0, content_block: { type: 'text', text: '' } });
  say('content_block_delta', { index: 0, delta: { type: 'text_delta', text } });
  if (cut) return void setTimeout(() => res.destroy(), 50);
  say('content_block_stop', { index: 0 });
  say('message_delta', { delta: { stop_reason: stop, stop_sequence: null }, usage: { output_tokens: 12 } });
  say('message_stop', {});
  res.end();
};

/** One turn whose every request `answers` answers, and how often the model was asked. */
async function turnOf(t, answers) {
  const dir = mkdtempSync(join(tmpdir(), 'agentrun-claude-lost-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  let asked = 0;
  const server = createServer(async (req, res) => {
    let sent = '';
    for await (const piece of req) sent += piece;
    if (req.method !== 'POST') return void res.writeHead(404).end();
    if (req.url.includes('count_tokens')) return void res.writeHead(200, { 'content-type': 'application/json' }).end('{"input_tokens":10}');
    asked++;
    answers(res, JSON.parse(sent));
  });
  await new Promise((up) => server.listen(0, '127.0.0.1', up));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const adapter = claudeAgentAdapter({
    model: 'claude-sonnet-5-6', provider: { origin: `http://127.0.0.1:${server.address().port}`, credential: () => 'provider-secret' }, price: () => 0, sessionsDir: join(dir, 'sessions'),
    confine: ({ command, args }) => ({ command: '/usr/bin/env', args: ['CLAUDE_CODE_MAX_RETRIES=1', command, ...args] }),
  });
  const session = await adapter.open({ key: 's1', label: 'root', system: [], tools: [], context: 'fresh' }, {
    writer: await memorySessionStore().open('s1'), signal: new AbortController().signal, onEvent: () => {}, gate: async () => 'allow',
    models: { beforeRequest: async () => ({ turn: 0 }), afterRequest: async () => {} },
  });
  t.after(() => session.close());
  await session.send('go');
  return { end: await session.turnEnd(), asked };
}

test('an answer cut off at every try: the turn fails in words the facts read as a model that did not answer', { skip, timeout: 90_000 }, async (t) => {
  const { end, asked } = await turnOf(t, answer('one two', { cut: true }));
  assert.equal(end.status, 'failed', JSON.stringify(end));
  assert.ok(end.error.includes(LOST), end.error);
  assert.ok(asked > 1, `asked ${asked} times`);
  assert.equal(facts.modelNotAnswering?.(end.error), true, end.error);
});

for (const [how, answers] of Object.entries({
  'refused for its budget with 400': refused(400, 'Budget has been exceeded! Current cost: 1.0, Max budget: 1.0'),
  'refused for its budget with 422': refused(422, 'Budget has been exceeded! Current cost: 1.0, Max budget: 1.0'),
  'turned away with 429': refused(429, 'Slow down'),
  'turned away with 503': refused(503, 'Not now'),
  'closed before its first word': (res) => res.destroy(),
  'declined by the model': answer('', { stop: 'refusal' }),
})) {
  test(`a request ${how}: the turn's words are never read so`, { skip, timeout: 90_000 }, async (t) => {
    const { end } = await turnOf(t, answers);
    t.diagnostic(JSON.stringify(end));
    assert.equal(facts.modelNotAnswering?.(end.error ?? ''), false, JSON.stringify(end));
  });
}

test('the words are read from their start alone, with the harness named before them or not', () => {
  assert.equal(facts.modelNotAnswering?.(LOST), true);
  assert.equal(facts.modelNotAnswering?.(`claude-agent: ${LOST}`), true);
  assert.equal(facts.modelNotAnswering?.(`the tool said: ${LOST}`), false);
  assert.equal(facts.modelNotAnswering?.('API Error: 502 the provider did not answer'), false);
});
