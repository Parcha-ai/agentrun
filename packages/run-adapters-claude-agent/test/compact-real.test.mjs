// A long session on a 200K model, on the pinned Claude CLI: it has to compact before its window is full. The host holds a
// turn's tool results to what the window has left, so the API never answers "prompt is too long", and a CLI that waits for
// that answer would sit at a full window and read nothing more. The provider is a local fake: no network.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { memorySessionStore } from '@parcha/agentrun-kernel/testing';
import { claudeAgentAdapter, verifyClaudeAgent } from '@parcha/agentrun-harness-claude';
import { fakeAnthropic } from '@parcha/agentrun-harness-claude/testing';
import { SUMMARY_NOTE } from '../dist/harness.js';

const required = process.env.AGENTRUN_CLAUDE_AGENT_REQUIRE_BINARY === '1';
let problem;
try { verifyClaudeAgent({}); } catch (error) { problem = `${error.name}: ${error.message}`; }
const FILE = 'word '.repeat(16_000);
const READS = 12;

test('a session that fills a 200K window: Claude Code compacts, in a turn, and the reads after it are whole', { skip: problem && !required ? problem : false, timeout: 120_000 }, async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'agentrun-claude-compact-real-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const read = [];
  let compactedAfter;
  let asked;
  let turnReads = 0;
  const provider = await fakeAnthropic({ reply: (request) => {
    const last = request.messages.at(-1).content;
    if (/Respond with TEXT ONLY/.test(JSON.stringify(last))) {
      compactedAfter = read.length;
      asked = [last].flat().map((part) => part.text ?? part).join('');
      return { text: '<summary>THE-SUMMARY of the files read</summary>' };
    }
    if (Object.keys(request.results).length && turnReads >= READS) return { text: 'all read' };
    turnReads += 1;
    return { tool: { name: 'mcp__hands__read', input: {} } };
  } });
  t.after(() => provider.close());
  const tool = { name: 'read', description: 'Reads the next file.', inputSchema: { type: 'object', properties: {} }, replay: 'never', call: async () => {
    read.push(`FILE-${read.length + 1}.`);
    return { text: `${read.at(-1)} ${FILE}` };
  } };
  const store = memorySessionStore();
  const spec = { key: 'step:compact', label: 'compact', system: ['Answer briefly.'], tools: [tool], context: 'fresh', contextWindow: 200_000 };
  const adapter = claudeAgentAdapter({ model: 'claude-haiku-4-5', provider: { origin: provider.url, credential: () => 'provider-secret' }, sessionsDir: root });
  const session = await adapter.open(spec, { store, writer: await store.open(spec.key), models: { beforeRequest: async () => {}, afterRequest: async () => {} }, signal: new AbortController().signal, onEvent: () => {} });
  t.after(() => session.close());
  await session.send('Read the twelve files.');
  assert.equal((await session.turnEnd()).status, 'completed');
  assert.ok(compactedAfter > 5, `it compacted near the end of its window, after ${compactedAfter} reads`);
  assert.ok(asked.includes(`Additional Instructions:\n${SUMMARY_NOTE}`), 'the summary is asked for the answers the user got');
  assert.ok(/\n9\. [^\n]+/.test(asked) && !/\n10\. /.test(asked.replace(SUMMARY_NOTE, '')), 'its own sections still end at 9');
  assert.equal(read.length, READS, 'no file was read twice');
  // The next turn is a new CLI on the same transcript: it starts from the summary, not from the whole history.
  turnReads = READS - 1;
  await session.send('Read one more.');
  assert.equal((await session.turnEnd()).status, 'completed');
  const { messages } = provider.messages().at(-1);
  const sent = JSON.stringify(messages);
  assert.ok(sent.includes('THE-SUMMARY') && !sent.includes('FILE-1.'), 'the model reads the summary in place of the first files');
  assert.ok(sent.split(FILE).length - 1 >= 2, 'the files read after it are whole');
  assert.ok(!provider.messages().some((request) => JSON.stringify(request.messages).includes('[not shown: this result is')), 'no read was refused for want of room');
});
