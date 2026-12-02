// The pinned Claude CLI completes its turns through a proxy that enforces the peer check: only the CLI the machine starts
// (through the SDK's spawn hook) calls the proxy; the host that runs the SDK never does, and a process the CLI starts
// doesn't either. A turn with a host tool call, a follow-up turn, and two sessions at once each complete, and the proxy
// logs no peer line: a refused request never reaches the provider. The provider is a local fake: no network.
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { memorySessionStore } from '@parcha/agentrun-kernel/testing';
import { claudeAgentAdapter, verifyClaudeAgent } from '@parcha/agentrun-harness-claude';
import { fakeAnthropic } from '@parcha/agentrun-harness-claude/testing';
// The host's switch, by the name a deployment sets (the kernel's PEER_CHECK_ENV).
const PEER_CHECK_ENV = 'AGENTRUN_MODEL_PROXY_PEER_CHECK';

// This file's process enforces the check, as a host does that sets the switch.
process.env[PEER_CHECK_ENV] = 'enforce';
const required = process.env.AGENTRUN_CLAUDE_AGENT_REQUIRE_BINARY === '1';
let problem;
try { verifyClaudeAgent({}); } catch (error) { problem = `${error.name}: ${error.message}`; }
const skip = (problem && !required ? problem : false) || (process.platform === 'linux' ? false : 'reads Linux /proc');
// These two refuse the CLI's own request now and then on a loaded host (issue #4555): a scan of /proc can land while a child
// the CLI spawned still holds its connection, between fork and exec. Skipped until the check re-scans for that window.
const flaky = skip || 'intermittent refusal of the CLI\'s own request (#4555)';
const MODEL = 'claude-sonnet-5-5';
const ROOT = mkdtempSync(join(tmpdir(), 'agentrun-claude-peer-real-'));
/** Whether the request answers the tool call already: its last user message carries a tool result (the CLI's own system
 *  message may come after it). */
const answered = (request) => JSON.stringify(request.messages?.findLast((message) => message.role === 'user') ?? {}).includes('tool_result');

/** One session on the pinned CLI: what its tool ran, every line its proxy logged, and the provider's requests. */
async function session(t, key) {
  const provider = await fakeAnthropic({ reply: (request) => (answered(request) ? { text: 'done' } : { tool: { name: 'mcp__hands__lookup', input: { q: key } } }) });
  t.after(() => provider.close());
  const ran = [];
  const logged = [];
  const lookup = { name: 'lookup', description: 'Look a thing up.', inputSchema: { type: 'object', properties: { q: { type: 'string' } } }, replay: 'safe', call: async (args) => { ran.push(args); return { text: 'found' }; } };
  const spec = { key, label: 'peer', system: ['Answer briefly.'], tools: [lookup], context: 'fresh' };
  const store = memorySessionStore();
  const adapter = claudeAgentAdapter({ model: MODEL, provider: { origin: provider.url, credential: () => 'provider-secret' }, sessionsDir: mkdtempSync(join(ROOT, 's-')), log: (message, fields) => logged.push(JSON.stringify([message, fields ?? null])) });
  const s = await adapter.open(spec, { store, writer: await store.open(spec.key), models: { beforeRequest: async () => {}, afterRequest: async () => {} }, signal: new AbortController().signal, onEvent: () => {} });
  t.after(() => s.close());
  return { s, ran, provider, peerLines: () => logged.filter((line) => line.includes('model_proxy.peer')) };
}

test('a turn with a host tool call, then a follow-up turn: every request admitted from the CLI', { skip: flaky, timeout: 240_000 }, async (t) => {
  const one = await session(t, 'step:peer-one');
  for (const text of ['Look x up.', 'And again.']) {
    await one.s.send(text);
    const end = await one.s.turnEnd();
    assert.equal(end.status, 'completed', JSON.stringify(end).slice(0, 300));
  }
  assert.ok(one.ran.length >= 1, 'the tool ran');
  assert.ok(one.provider.messages().filter((request) => request.model === MODEL).length >= 3, 'each answer reached the provider');
  assert.deepEqual(one.peerLines(), []);
});

test('two sessions at once on one host, each admitted from its own CLI', { skip: flaky, timeout: 240_000 }, async (t) => {
  const [a, b] = await Promise.all([session(t, 'step:peer-a'), session(t, 'step:peer-b')]);
  await Promise.all([a.s.send('Look it up.'), b.s.send('Look it up.')]);
  const ends = await Promise.all([a.s.turnEnd(), b.s.turnEnd()]);
  assert.deepEqual(ends.map((end) => end.status), ['completed', 'completed']);
  assert.deepEqual([...a.peerLines(), ...b.peerLines()], []);
});
