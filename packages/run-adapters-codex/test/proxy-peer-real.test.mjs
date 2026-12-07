// The pinned Codex completes its turns through a proxy that enforces the peer check: only the app-server the machine
// spawned calls the proxy, in the classic shape and in code mode (whose exec runs in Codex's code-mode host, a child of
// app-server that never calls it), with a host tool called from inside exec, over several turns, and with two sessions at
// once. A refused request never reaches the provider, and the proxy logs it; so each turn below that ends with every
// answer asked for and no peer line logged was admitted end to end. The model is a scripted fetch: no network.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { memorySessionStore } from '@parcha/agentrun-kernel/testing';
import { codexAdapter } from '@parcha/agentrun-harness-codex';
import { findCodex } from '../dist/binary.js';
import { verifyCodexBinary } from '../dist/verify.js';
import { CLASSIC_MODEL, exec } from './offer.mjs';
// The host's switch, by the name a deployment sets (the kernel's PEER_CHECK_ENV).
const PEER_CHECK_ENV = 'AGENTRUN_MODEL_PROXY_PEER_CHECK';

// This file's process enforces the check, as a host does that sets the switch.
process.env[PEER_CHECK_ENV] = 'enforce';
const binary = verifyCodexBinary(findCodex());
const problem = binary instanceof Error ? binary.message : undefined;
const skip = (problem && process.env.AGENTRUN_CODEX_REQUIRE_BINARY !== '1' ? problem : false) || (process.platform === 'linux' ? false : 'reads Linux /proc');
const ROOT = mkdtempSync(join(tmpdir(), 'agentrun-codex-peer-real-'));
after(() => rmSync(ROOT, { recursive: true, force: true }));
const MODELS = { beforeRequest: async () => ({ turn: 0 }), afterRequest: async () => {} };
const usage = { input_tokens: 10, input_tokens_details: null, output_tokens: 2, output_tokens_details: null, total_tokens: 12 };
const sse = (n, items) => [
  { type: 'response.created', response: { id: `resp_${n}` } },
  ...items.map((item) => ({ type: 'response.output_item.done', item })),
  { type: 'response.completed', response: { id: `resp_${n}`, usage } },
].map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join('');
const say = (n) => ({ type: 'message', role: 'assistant', id: `msg_${n}`, content: [{ type: 'output_text', text: 'done' }] });

/** One session on the pinned Codex: `answer(n)` is the n-th answer's items. What it was asked, what its tool ran, and
 *  every line its proxy logged. */
async function session(t, model, answer, key = 's1') {
  const seen = [];
  const logged = [];
  const ran = [];
  const adapter = codexAdapter({
    model,
    provider: { origin: 'https://provider.invalid', credential: () => 'provider-secret' },
    price: () => 0,
    sessionsDir: mkdtempSync(join(ROOT, 'sessions-')),
    log: (message, fields) => logged.push(JSON.stringify([message, fields ?? null])),
    fetch: async (_url, init) => {
      seen.push(JSON.parse(init.body));
      return new Response(sse(seen.length, answer(seen.length)), { status: 200, headers: { 'content-type': 'text/event-stream' } });
    },
  });
  const lookup = { name: 'lookup', description: 'Look a thing up.', inputSchema: { type: 'object', properties: { q: { type: 'string' } } }, call: async (args) => { ran.push(args); return { text: 'found' }; } };
  const store = memorySessionStore();
  const a = await adapter.open({ key, label: 'root', system: [], tools: [lookup], context: 'fresh' }, { writer: await store.open(key), models: MODELS, signal: new AbortController().signal, onEvent: () => {}, gate: async () => 'allow' });
  t.after(() => a.close());
  const peerLines = () => logged.filter((line) => line.includes('model_proxy.peer'));
  return { a, seen, ran, peerLines };
}

test('a classic-shape turn with a host tool call, then a second turn: every request admitted from app-server', { skip, timeout: 180_000 }, async (t) => {
  const s = await session(t, CLASSIC_MODEL, (n) => (n === 1 ? [{ type: 'function_call', name: 'lookup', arguments: '{"q":"x"}', call_id: 'call_1' }] : [say(n)]));
  await s.a.send('go');
  await s.a.turnEnd();
  await s.a.send('again');
  await s.a.turnEnd();
  assert.deepEqual(s.ran, [{ q: 'x' }]);
  assert.equal(s.seen.length, 3, 'three answers asked for, each reached the provider');
  assert.deepEqual(s.peerLines(), []);
});

test("a code-mode turn whose exec calls a host tool (Codex's code-mode host runs it): every request admitted from app-server", { skip, timeout: 180_000 }, async (t) => {
  const s = await session(t, 'gpt-6-sol', (n) => (n === 1 ? [exec('call_js', 'text(JSON.stringify(await tools.lookup({ q: "y" })));')] : [say(n)]));
  await s.a.send('go');
  await s.a.turnEnd();
  assert.deepEqual(s.ran, [{ q: 'y' }], 'the nested call ran');
  assert.equal(s.seen.length, 2);
  assert.deepEqual(s.peerLines(), []);
});

test('two sessions at once on one host, each admitted from its own app-server', { skip, timeout: 180_000 }, async (t) => {
  const one = await session(t, CLASSIC_MODEL, (n) => [say(n)], 's-one');
  const two = await session(t, CLASSIC_MODEL, (n) => [say(n)], 's-two');
  await Promise.all([one.a.send('go'), two.a.send('go')]);
  await Promise.all([one.a.turnEnd(), two.a.turnEnd()]);
  assert.equal(one.seen.length, 1);
  assert.equal(two.seen.length, 1);
  assert.deepEqual([...one.peerLines(), ...two.peerLines()], []);
});
