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

/** One turn that edits and one more after it, the tool answering with `hunks` or none: the client attached before it, one
 *  that joins after it, and each tool result the model was then sent. */
async function editedTurn(t, hunks) {
  const root = mkdtempSync(join(tmpdir(), 'agentrun-claude-edit-hunks-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const provider = await fakeAnthropic({ reply: (request) => (request.text.includes('again') || Object.keys(request.results).length ? { text: 'done' } : { tool: { id: 'toolu_edit', name: 'mcp__hands__edit', input: { path: 'a.ts' } } }) });
  t.after(() => provider.close());
  const store = memorySessionStore();
  const edit = { name: 'edit', description: 'Edit a file.', inputSchema: { type: 'object', properties: { path: { type: 'string' } } }, replay: 'never', call: async () => ({ text: TEXT, ...(hunks ? { hunks } : {}) }) };
  const spec = { key: 'step:edit-hunks', label: 'edit hunks', system: ['Answer briefly.'], tools: [edit], context: 'fresh' };
  const adapter = claudeAgentAdapter({ model: 'claude-haiku-4-5', provider: { origin: provider.url, credential: () => 'provider-secret' }, sessionsDir: root, attach: true });
  const session = await adapter.open(spec, { store, writer: await store.open(spec.key), models: { beforeRequest: async () => {}, afterRequest: async () => {} }, signal: new AbortController().signal, onEvent: () => {} });
  t.after(() => session.close());
  const attached = () => {
    const frames = [];
    session.attach({ send: (frame) => frames.push(structuredClone(frame)) }, { submit: async () => {}, interrupt: async () => {} });
    return frames;
  };
  const resultOf = (messages) => messages.find((message) => Array.isArray(message?.message?.content) && message.message.content.some((block) => block.type === 'tool_result'));

  const live = attached();
  await session.send('Edit a.ts.');
  assert.equal((await session.turnEnd()).status, 'completed');
  const later = attached();
  for (const end = Date.now() + 10_000; later.length === 0 && Date.now() < end; ) await new Promise((resolve) => setTimeout(resolve, 20));
  // The request after the call, and the next turn's, which the CLI makes from its transcript.
  await session.send('Once again.');
  assert.equal((await session.turnEnd()).status, 'completed');
  const requests = provider.messages().slice(1);
  assert.equal(requests.length, 2);
  return {
    live: resultOf(live.map((frame) => frame.message)),
    past: resultOf(later[0].history),
    requests: requests.map((request) => JSON.stringify(request)),
    read: requests.map((request) => request.messages.flatMap((message) => (Array.isArray(message.content) ? message.content : [])).find((block) => block.type === 'tool_result').content),
  };
}

test('a host tool that answers with hunks: the live frame and a later client\'s history carry them, the model reads the text alone', { skip: problem && !required ? problem : false, timeout: 120_000 }, async (t) => {
  const [with_, without] = [await editedTurn(t, HUNKS), await editedTurn(t)];
  for (const [name, frame] of [['live', with_.live], ['the history', with_.past]]) assert.deepEqual(frame.tool_use_result?._meta, { 'agentrun/editHunks': HUNKS }, name);
  for (const frame of [without.live, without.past]) assert.equal(frame.tool_use_result?._meta, undefined, 'no hunks, no _meta of ours');
  // What the model reads of the call is what it reads of one with no hunks, letter for letter.
  assert.deepEqual(with_.read, without.read);
  assert.match(with_.read[0][0].text, /^Successfully replaced 1 block\(s\) in a\.ts\./);
  for (const request of with_.requests) assert.doesNotMatch(request, /HUNK-|editHunks|newStart/);
});
