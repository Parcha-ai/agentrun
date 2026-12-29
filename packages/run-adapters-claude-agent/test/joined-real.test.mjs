// Messages that wait together for a turn, on the pinned Claude CLI: it hands them to the model as one user message, under
// the last one's id, and names the others in its transcript (`mergedSendUuids`). The session must say the model took each
// of them: one it leaves out is sent again when the run wakes. The provider is a local fake: no network.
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

test('three messages sent while the model answers: the CLI joins them into one, and the session says the model took each', { skip: problem && !required ? problem : false, timeout: 120_000 }, async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'agentrun-claude-joined-real-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const asked = Promise.withResolvers();
  const letGo = Promise.withResolvers();
  const provider = await fakeAnthropic({ reply: () => {
    asked.resolve();
    return { hold: letGo.promise, then: { text: 'ok' } };
  } });
  t.after(() => provider.close());
  const store = memorySessionStore();
  const spec = { key: 'step:joined', label: 'joined', system: ['Answer briefly.'], tools: [], context: 'fresh' };
  const adapter = claudeAgentAdapter({ model: 'claude-haiku-4-5', provider: { origin: provider.url, credential: () => 'provider-secret' }, sessionsDir: root });
  const events = [];
  const open = async () => {
    const session = await adapter.open(spec, { store, writer: await store.open(spec.key), models: { beforeRequest: async () => {}, afterRequest: async () => {} }, signal: new AbortController().signal, onEvent: (event) => events.push(event) });
    t.after(() => session.close());
    return session;
  };
  const texts = ['message one', 'message two', 'message three'];
  const taken = () => events.filter((e) => e.type === 'message_taken').flatMap((e) => e.ids).filter((id) => texts.includes(id));
  const session = await open();
  await session.send('Say ok.');
  await asked.promise;
  await Promise.all(texts.map((text) => session.steer(text, text)));
  // Handed to the CLI is not yet waiting in it: its transcript says when each is (`enqueue`). One it reads after the
  // answer would start a turn of its own.
  const waiting = async () => {
    const log = JSON.stringify(await store.read(spec.key));
    return texts.every((text) => log.includes(`"content":${JSON.stringify(text)}`));
  };
  for (const end = Date.now() + 20_000; !(await waiting()); await new Promise((resolve) => setTimeout(resolve, 10))) assert.ok(Date.now() < end, 'the three wait in the CLI');
  letGo.resolve();
  assert.equal((await session.turnEnd()).status, 'completed');
  await session.close();
  assert.equal(provider.messages().length, 2, 'one turn for the first message, one for the three');
  assert.ok(JSON.stringify(provider.messages().at(-1).messages.at(-1)).includes(texts.join('\\n')), 'the model was handed the three as one');
  assert.deepEqual(taken(), texts);
  // The next runner hands the same messages on again: the model has them all, so none is sent.
  events.length = 0;
  const next = await open();
  for (const text of texts) await next.steer(text, text);
  assert.deepEqual(taken(), texts);
  assert.equal(provider.messages().length, 2, 'nothing was sent again');
});
