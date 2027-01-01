import assert from 'node:assert/strict';
import { test } from 'node:test';
import { offlineAdapters, question } from '../lib/offline.ts';
import { runWithSteps, type RunMessage } from '../lib/run.ts';
import { POST } from '../app/api/run/route.ts';

async function collect(noEvidence = false, input = { question }) {
  const messages: RunMessage[] = [];
  await runWithSteps(input, offlineAdapters({ noEvidence }), message => messages.push(message));
  return messages;
}

test('reports each step, then the retained evidence', async () => {
  const messages = await collect();
  assert.deepEqual(messages.map(m => m.type === 'step' ? `${m.label}:${m.status}` : m.type), [
    'search:running', 'search:ok', 'screen-evidence:running', 'screen-evidence:ok', 'missing-evidence:ok', 'complete',
  ]);
  const search = messages.find(m => m.type === 'step' && m.label === 'search' && m.status === 'ok');
  assert.equal((search as any).result.sources.length, 3);
  const screen = messages.find(m => m.type === 'step' && m.label === 'screen-evidence' && m.status === 'ok');
  assert.deepEqual((screen as any).result, { kept: [0, 1], scores: [0.95, 0.95, 0.05] });
  const last = messages.at(-1)!;
  assert.equal(last.type, 'complete');
  if (last.type === 'complete') assert.deepEqual(last.output.map(s => s.id), ['review-policy', 'incident-policy']);
});

test('missing evidence escalates instead of answering', async () => {
  const messages = await collect(true);
  assert.deepEqual(messages.slice(-2).map(m => m.type === 'step' ? `${m.label}:${m.status}` : m.type), ['missing-evidence:escalated', 'escalated']);
  const last = messages.at(-1)!;
  if (last.type === 'escalated') assert.equal(last.kind, 'needs_research');
});

test('a failed tool call is reported on its step and ends the run', async () => {
  const messages = await collect(false, { question: 'Something the fixture does not cover' });
  const failed = messages.find(m => m.type === 'step' && m.status === 'failed');
  assert.equal(failed?.type === 'step' && failed.label, 'search');
  assert.equal(messages.at(-1)!.type, 'error');
});

test('the route streams NDJSON and rejects a bad body', async () => {
  const bad = await POST(new Request('http://localhost/api/run', { method: 'POST', body: '{}' }));
  assert.equal(bad.status, 400);

  const response = await POST(new Request('http://localhost/api/run', { method: 'POST', body: JSON.stringify({ question, noEvidence: true }) }));
  assert.equal(response.headers.get('content-type'), 'application/x-ndjson; charset=utf-8');
  const lines = (await response.text()).trim().split('\n').map(line => JSON.parse(line) as RunMessage);
  assert.equal(lines.at(-1)!.type, 'escalated');
});
