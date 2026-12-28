// An edit's hunks to a joined terminal, on the pinned Claude CLI: a host tool's answer carries them beside its text, the
// CLI hands them to the SDK's reader in the answer's `_meta` and writes them into its transcript (`mcpMeta`), and never
// shows them to the model. The provider is a local fake: no network.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { memorySessionStore } from '@parcha/agentrun-kernel/testing';
import { claudeAgentAdapter, verifyClaudeAgent } from '@parcha/agentrun-harness-claude';
import { fakeAnthropic } from '@parcha/agentrun-harness-claude/testing';

const required = process.env.AGENTRUN_CLAUDE_AGENT_REQUIRE_BINARY === '1';
let problem;
try { verifyClaudeAgent({}); } catch (error) { problem = `${error.name}: ${error.message}`; }

const TEXT = 'Successfully replaced 1 block(s) in a.ts.';
const HUNKS = [{ oldStart: 3, oldLines: 2, newStart: 3, newLines: 2, lines: [' kept', '-HUNK-OLD', '+HUNK-NEW'] }];

test('a host tool that answers with hunks: the live frame and a later client\'s history carry them, the model reads the text alone', { skip: problem && !required ? problem : false, timeout: 120_000 }, async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'agentrun-claude-edit-hunks-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const provider = await fakeAnthropic({ reply: (request) => (request.text.includes('again') || Object.keys(request.results).length ? { text: 'done' } : { tool: { name: 'mcp__hands__edit', input: { path: 'a.ts' } } }) });
  t.after(() => provider.close());
  const store = memorySessionStore();
  const edit = { name: 'edit', description: 'Edit a file.', inputSchema: { type: 'object', properties: { path: { type: 'string' } } }, replay: 'never', call: async () => ({ text: TEXT, hunks: HUNKS }) };
  const spec = { key: 'step:edit-hunks', label: 'edit hunks', system: ['Answer briefly.'], tools: [edit], context: 'fresh' };
  const adapter = claudeAgentAdapter({ model: 'claude-haiku-4-5', provider: { origin: provider.url, credential: () => 'provider-secret' }, sessionsDir: root, attach: true });
  const events = [];
  const session = await adapter.open(spec, { store, writer: await store.open(spec.key), models: { beforeRequest: async () => {}, afterRequest: async () => {} }, signal: new AbortController().signal, onEvent: (event) => events.push(event) });
  t.after(() => session.close());
  const door = { submit: async () => {}, interrupt: async () => {} };
  const join_ = () => {
    const frames = [];
    session.attach({ send: (frame) => frames.push(structuredClone(frame)) }, door);
    return frames;
  };
  const resultOf = (messages) => messages.find((message) => message?.type === 'user' && Array.isArray(message.message.content) && message.message.content.some((block) => block.type === 'tool_result'));
  const textOf = (message) => message.message.content[0].content;
  const shown = (message) => message.tool_use_result?._meta?.['agentrun/editHunks'];

  const live = join_();
  await session.send('Edit a.ts.');
  assert.equal((await session.turnEnd()).status, 'completed');
  const frame = resultOf(live.map((one) => one.message));
  assert.deepEqual(shown(frame), HUNKS, 'live');
  assert.deepEqual(textOf(frame), [{ type: 'text', text: TEXT }]);

  const later = join_();
  for (const end = Date.now() + 10_000; later.length === 0 && Date.now() < end; ) await new Promise((resolve) => setTimeout(resolve, 20));
  const past = resultOf(later[0].history);
  assert.deepEqual(shown(past), HUNKS, 'the history');
  assert.deepEqual(textOf(past), [{ type: 'text', text: TEXT }]);

  // The request after the call, and the next turn's, which the CLI makes from its transcript.
  await session.send('Once again.');
  assert.equal((await session.turnEnd()).status, 'completed');
  const requests = provider.messages();
  assert.equal(requests.length, 3);
  for (const request of requests.slice(1)) {
    const result = request.messages.flatMap((message) => (Array.isArray(message.content) ? message.content : [])).find((block) => block.type === 'tool_result');
    assert.deepEqual(result.content, [{ type: 'text', text: TEXT }]);
    assert.doesNotMatch(JSON.stringify(request), /HUNK-|editHunks|newStart/);
  }
});
