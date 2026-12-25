// A tool call whose arguments break off is never run: the actual pinned CLI, its model a scripted local server. The
// arguments end inside a string or right after the last one, and the answer says it finished or that it reached its
// output limit. No provider credentials, external network or paid request.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { claudeAgentAdapter } from '@parcha/agentrun-harness-claude';
import { memorySessionStore } from '@parcha/agentrun-kernel/testing';
import { findClaudeExecutable } from '../dist/binary.js';

const skip = findClaudeExecutable() ? false : 'Claude Code is not installed';
const ARGS = JSON.stringify({ path: 'a.txt', content: 'line one\nline two' });
const CUTS = { 'inside a string': ARGS.slice(0, ARGS.indexOf('e two')), 'after the last string': ARGS.slice(0, -1) };
const usage = { input_tokens: 10, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 12 };

/** One turn whose first answer is a call with `args`, sent in pieces and ended with `stop`; every later answer is text. */
async function turnOf(t, args, stop) {
  const dir = mkdtempSync(join(tmpdir(), 'agentrun-claude-cut-call-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const asked = [];
  const server = createServer(async (req, res) => {
    let sent = '';
    for await (const piece of req) sent += piece;
    if (req.method !== 'POST') return void res.writeHead(404).end();
    if (req.url.includes('count_tokens')) return void res.writeHead(200, { 'content-type': 'application/json' }).end('{"input_tokens":10}');
    const body = JSON.parse(sent);
    asked.push(body);
    const call = asked.length === 1;
    const say = (type, more) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...more })}\n\n`);
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    say('message_start', { message: { id: `msg_${asked.length}`, type: 'message', role: 'assistant', model: body.model, content: [], stop_reason: null, stop_sequence: null, usage } });
    say('content_block_start', { index: 0, content_block: call ? { type: 'tool_use', id: 'toolu_1', name: 'mcp__hands__write', input: {} } : { type: 'text', text: '' } });
    for (const piece of (call ? args : 'done').match(/[^]{1,9}/g)) say('content_block_delta', { index: 0, delta: call ? { type: 'input_json_delta', partial_json: piece } : { type: 'text_delta', text: piece } });
    say('content_block_stop', { index: 0 });
    say('message_delta', { delta: { stop_reason: call ? stop : 'end_turn', stop_sequence: null }, usage: { output_tokens: 12 } });
    say('message_stop', {});
    res.end();
  });
  await new Promise((up) => server.listen(0, '127.0.0.1', up));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const adapter = claudeAgentAdapter({ model: 'claude-sonnet-5-5', provider: { origin: `http://127.0.0.1:${server.address().port}`, credential: () => 'provider-secret' }, price: () => 0, sessionsDir: join(dir, 'sessions') });
  const ran = [];
  const write = { name: 'write', description: 'Write a file.', inputSchema: { type: 'object', properties: { path: { type: 'string' }, content: { type: 'string' } }, required: ['path', 'content'] }, replay: 'never', call: async (given) => { ran.push(given); return { text: 'written' }; } };
  const session = await adapter.open({ key: 's1', label: 'root', system: [], tools: [write], context: 'fresh' }, {
    writer: await memorySessionStore().open('s1'), signal: new AbortController().signal, onEvent: () => {}, gate: async () => 'allow',
    models: { beforeRequest: async () => ({ turn: 0 }), afterRequest: async () => {} },
  });
  t.after(() => session.close());
  await session.send('go');
  const end = await session.turnEnd();
  assert.equal(end.status, 'completed', JSON.stringify(end));
  return { ran, asked };
}

test('a call whose arguments came whole runs once', { skip, timeout: 60_000 }, async (t) => {
  const { ran } = await turnOf(t, ARGS, 'tool_use');
  assert.deepEqual(ran, [JSON.parse(ARGS)]);
});

for (const [where, args] of Object.entries(CUTS)) for (const [how, stop] of [['finished', 'tool_use'], ['at its output limit', 'max_tokens']]) {
  test(`a call whose arguments end ${where} is not run, its answer ${how}: the model is asked again`, { skip, timeout: 60_000 }, async (t) => {
    const { ran, asked } = await turnOf(t, args, stop);
    assert.deepEqual(ran, []);
    assert.equal(asked.length, 2);
  });
}
