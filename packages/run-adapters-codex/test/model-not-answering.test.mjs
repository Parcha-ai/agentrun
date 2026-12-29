// The end words of a Codex turn whose model's service failed: which of them the adapter's facts read as a service that
// did not answer, and that the pinned Codex says them, its model a scripted fetch behind the local proxy. No provider
// credentials and no external network.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { codexAdapter } from '@parcha/agentrun-harness-codex';
import { memorySessionStore } from '@parcha/agentrun-kernel/testing';
import { findCodex } from '../dist/binary.js';
import { facts } from '../dist/facts.js';
import { verifyCodexBinary } from '../dist/verify.js';

const SAID = [
  'We’re currently experiencing high demand, which may cause temporary errors.',
  "We're currently experiencing high demand, which may cause temporary errors.",
  'stream disconnected before completion: stream closed before response.completed',
  'Selected model is at capacity. Please try a different model.',
];

test('a model service that did not answer is read from the whole start of the error, with or without the adapter name', () => {
  for (const said of SAID) for (const error of [said, `codex: ${said}`]) assert.equal(facts.modelNotAnswering?.(error), true, error);
  for (const error of [
    'unexpected status 503 Service Unavailable: stand-in fault',
    'codex: the harness could not reach its door',
    ...SAID.map((said) => `the tool said: ${said}`),
  ]) assert.equal(facts.modelNotAnswering?.(error), false, error);
});

const binary = verifyCodexBinary(findCodex());
const problem = binary instanceof Error ? binary.message : undefined;
const skip = problem && process.env.AGENTRUN_CODEX_REQUIRE_BINARY !== '1' ? problem : false;

/** The error one turn of the pinned Codex ends on when each of its requests is answered by `answer`. */
async function endOf(t, answer) {
  const dir = mkdtempSync(join(tmpdir(), 'agentrun-codex-outage-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const adapter = codexAdapter({
    model: 'gpt-6.3-astra', provider: { origin: 'https://provider.invalid', credential: () => 'provider-secret' }, price: () => 0, sessionsDir: join(dir, 'sessions'),
    fetch: async () => answer(),
  });
  const session = await adapter.open({ key: 's1', label: 'root', system: [], tools: [], context: 'fresh' }, {
    writer: await memorySessionStore().open('s1'), signal: new AbortController().signal, onEvent: () => {}, gate: async () => 'allow',
    models: { beforeRequest: async () => ({ turn: 0 }), afterRequest: async () => {} },
  });
  t.after(() => session.close());
  await session.send('go');
  const end = await session.turnEnd();
  assert.equal(end.status, 'failed', JSON.stringify(end));
  return end.error;
}

const refused = (status) => () => new Response(JSON.stringify({ error: { message: 'stand-in fault', type: 'server_error', code: null } }), { status, headers: { 'content-type': 'application/json' } });
const cut = () => new Response('event: response.created\ndata: {"type":"response.created","response":{"id":"r1"}}\n\n', { status: 200, headers: { 'content-type': 'text/event-stream' } });

for (const [name, answer, read] of [
  ['a 429 on every try', refused(429), (error) => { assert.match(error, /^(codex: )?exceeded retry limit, last status: 429 /); assert.equal(facts.modelNotAnswering?.(error), false, error); }],
  ['an answer that breaks off', cut, (error) => assert.equal(facts.modelNotAnswering?.(error), true, error)],
]) {
  test(`the pinned Codex's end words for ${name}`, { skip, timeout: 60_000 }, async (t) => {
    read(await endOf(t, answer));
  });
}
