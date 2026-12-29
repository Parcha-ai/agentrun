// A platform stopping a host's container signals every process in it, the pinned Claude CLI too, which exits once the call
// under way has ended. The host drains, so the turn has to go on: the drive is rebuilt from the log, however long the turn
// has run (a host that gives no deadline has none to run out). The provider is a local fake: no network.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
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
const skip = process.platform !== 'linux' ? 'reads its own children with ps' : problem && !required ? problem : false;
const calls = (request) => JSON.stringify(request.messages).split('"tool_result"').length - 1;
/** The CLIs this test process started, so nothing else on the machine is ever signalled. */
const clis = () => execFileSync('ps', ['-ww', '-o', 'pid=,args=', '--ppid', String(process.pid)]).toString().split('\n').filter((line) => /stream-json/.test(line)).map((line) => Number.parseInt(line, 10));

test('a stop signal that ends the CLI in a turn of ten minutes: the turn goes on in a new one, with the result of the call under way', { skip, timeout: 120_000 }, async (t) => {
  const now = Date.now;
  const root = mkdtempSync(join(tmpdir(), 'agentrun-claude-stop-real-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  let signalled;
  const provider = await fakeAnthropic({ reply: async (request) => {
    // Nothing is answered while the signalled CLI lives: a quick answer would let it end the turn before it exits.
    for (const end = now() + 30_000; signalled && clis().includes(signalled) && now() < end; ) await new Promise((resolve) => setTimeout(resolve, 100));
    return calls(request) >= 2 ? { text: 'both done' } : { tool: { name: 'mcp__hands__step', input: {} } };
  } });
  t.after(() => provider.close());
  t.after(() => { Date.now = now; });
  let ran = 0;
  const step = { name: 'step', description: 'One step.', inputSchema: { type: 'object', properties: {} }, replay: 'never', call: async () => {
    ran += 1;
    if (ran === 1) {
      Date.now = () => now() + 600_000;
      [signalled] = clis();
      process.kill(signalled, 'SIGTERM');
      await new Promise((resolve) => setTimeout(resolve, 1_500));
    }
    return { text: `MARK-${ran}` };
  } };
  const store = memorySessionStore();
  const spec = { key: 'step:stop', label: 'stop', system: ['Answer briefly.'], tools: [step], context: 'fresh' };
  const logged = [];
  const adapter = claudeAgentAdapter({ model: 'claude-sonnet-5-5', provider: { origin: provider.url, credential: () => 'provider-secret' }, sessionsDir: root, log: (message) => logged.push(message) });
  const session = await adapter.open(spec, { store, writer: await store.open(spec.key), models: { beforeRequest: async () => {}, afterRequest: async () => {} }, signal: new AbortController().signal, onEvent: () => {} });
  t.after(() => session.close());
  await session.send('Do the two steps.');
  const end = await session.turnEnd();
  assert.equal(end.status, 'completed', `${JSON.stringify(end).slice(0, 300)} ${logged.join('\n')}`);
  assert.ok(signalled, 'the CLI was found and signalled');
  assert.ok(logged.some((message) => /rebuilt from the log/.test(message)), 'the CLI was ended by the signal');
  assert.equal(ran, 2, 'no step ran twice');
  assert.ok(provider.messages().some((request) => JSON.stringify(request.messages).includes('MARK-1')), 'the result of the call under way reached the model');
});
