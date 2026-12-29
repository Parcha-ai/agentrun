// A host's provider headers (CodexProvider.headers: a gateway's spend-logs metadata, which names the run, turn and
// attempt each request was made for, and its request tags, which name the attempt) go with every model request the session's proxy forwards, after Codex's own, so
// Codex can neither set nor override them, and they never reach its process. Without them a gateway's spend log can't
// tell a cut attempt's requests from the turn's billable ones. The stand-in app-server (fake-app-server.mjs) behind the
// real model proxy, the provider a fetch: no binary, no key, no network.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createHarnessRunner } from '@parcha/agentrun-kernel';
import { memorySessionStore } from '@parcha/agentrun-kernel/testing';
import { codexAdapter } from '@parcha/agentrun-harness-codex';

process.env.AGENTRUN_CODEX_STANDIN = '1';
const FAKE = fileURLToPath(new URL('./fake-app-server.mjs', import.meta.url));
const ROOT = mkdtempSync(join(tmpdir(), 'agentrun-codex-headers-'));
after(() => rmSync(ROOT, { recursive: true, force: true }));
const METADATA = 'x-litellm-spend-logs-metadata';
const TAGS = 'x-litellm-tags';
const SAID = JSON.stringify({ agentrun_run_id: 'run_abc', agentrun_turn: 2, agentrun_attempt: 3 });
const request = { kind: 'agent', label: 'headers', system: [], user: 'What is 2 plus 2?', schema: { type: 'object', required: ['answer'], properties: { answer: { type: 'string' } } }, tools: [] };

/** A Codex adapter on the stand-in whose provider fetch records each request's URL and headers into `sent`. */
function adapterWith(sent, provider) {
  const dir = mkdtempSync(join(ROOT, 'n-'));
  const fetch = async (input, init) => {
    sent.push({ url: String(input instanceof Request ? input.url : input), headers: new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined)) });
    const events = [{ delta: 'ok', type: 'response.output_text.delta' }, { delta: '', type: 'response.completed', response: { usage: { input_tokens: 12, output_tokens: 3 } } }];
    return new Response(`${events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join('')}data: [DONE]\n\n`, { status: 200, headers: { 'content-type': 'text/event-stream' } });
  };
  return codexAdapter({ model: 'luna-test', provider: { origin: 'https://provider.invalid', credential: () => 'k', ...provider }, sessionsDir: join(dir, 'sessions'), standIn: { command: process.execPath, args: [FAKE], env: { FAKE_CODEX_MODEL: 'remote' } }, fetch });
}

test("a provider's headers go with every model request the session's proxy forwards", { timeout: 60_000 }, async () => {
  const sent = [];
  const node = createHarnessRunner(adapterWith(sent, { headers: { [METADATA]: SAID, [TAGS]: 'agentrun_attempt:3' } }), { store: memorySessionStore(), tools: [], maxTurns: 2 });
  await node(request).catch(() => undefined);
  const responses = sent.filter((r) => r.url.endsWith('/responses'));
  assert.ok(responses.length >= 1, `the session asked the provider: ${JSON.stringify(sent.map((r) => r.url))}`);
  for (const r of responses) assert.equal(r.headers.get(METADATA), SAID, 'the metadata header, as the host gave it');
  for (const r of responses) assert.equal(r.headers.get(TAGS), 'agentrun_attempt:3', 'the attempt tag, as the host gave it');
});

test('with no provider headers, a request carries none of them', { timeout: 60_000 }, async () => {
  const sent = [];
  const node = createHarnessRunner(adapterWith(sent, {}), { store: memorySessionStore(), tools: [], maxTurns: 2 });
  await node(request).catch(() => undefined);
  const responses = sent.filter((r) => r.url.endsWith('/responses'));
  assert.ok(responses.length >= 1);
  for (const r of responses) assert.equal(r.headers.get(METADATA), null);
  for (const r of responses) assert.equal(r.headers.get(TAGS), null);
});

test("a provider header the proxy can't send is refused when the adapter is made", () => {
  assert.throws(() => codexAdapter({ model: 'luna-test', provider: { origin: 'https://provider.invalid', credential: () => 'k', headers: { 'bad name': 'v' } }, standIn: { command: process.execPath, args: [FAKE] } }), /agentrun-harness-codex: provider\.headers/);
});
