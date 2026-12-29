// A joined terminal asks what fills the context (`get_context_usage`) of a session on the pinned Claude CLI: it is
// answered in a turn, and after it, when no CLI runs, and neither asks the provider anything. The provider is a local
// fake: no network.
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

test('a joined terminal\'s context question is answered in a turn and after it, with no request to the provider', { skip: problem && !required ? problem : false, timeout: 120_000 }, async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'agentrun-claude-context-real-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  /** One turn held open at the provider; with `attach`, a client asks in it and after it. */
  const turn = async (attach) => {
    const asked = Promise.withResolvers();
    const letGo = Promise.withResolvers();
    const provider = await fakeAnthropic({ reply: () => {
      asked.resolve();
      return { hold: letGo.promise, then: { text: 'ok' } };
    } });
    t.after(() => provider.close());
    const store = memorySessionStore();
    const spec = { key: 'step:context', label: 'context', system: ['Answer briefly.'], tools: [], context: 'fresh' };
    const adapter = claudeAgentAdapter({ model: 'claude-haiku-4-5', provider: { origin: provider.url, credential: () => 'provider-secret' }, sessionsDir: join(root, String(attach)), attach });
    const session = await adapter.open(spec, { store, writer: await store.open(spec.key), models: { beforeRequest: async () => {}, afterRequest: async () => {} }, signal: new AbortController().signal, onEvent: () => {} });
    t.after(() => session.close());
    const answers = new Map();
    const attached = attach ? session.attach({ send: (frame) => {
      const response = frame.message?.type === 'control_response' ? frame.message.response : undefined;
      if (response) answers.get(response.request_id)?.resolve(response);
    } }, { submit: async () => {}, interrupt: async () => {} }) : undefined;
    const usage = async (id) => {
      const answer = Promise.withResolvers();
      answers.set(id, answer);
      attached.receive({ event: { type: 'control_request', request_id: id, request: { subtype: 'get_context_usage' } } });
      const response = await answer.promise;
      assert.equal(response.subtype, 'success', response.error);
      assert.ok(response.response.totalTokens > 0 && response.response.categories.length > 0, JSON.stringify(response.response).slice(0, 500));
    };
    await session.send('Say ok.');
    await asked.promise;
    if (attach) await usage('in-turn');
    letGo.resolve();
    assert.equal((await session.turnEnd()).status, 'completed');
    await session.close();
    if (attach) await usage('after');
    return provider.requests.map((request) => `${request.method} ${request.path}`);
  };

  const without = await turn(false);
  assert.deepEqual(await turn(true), without);
});
