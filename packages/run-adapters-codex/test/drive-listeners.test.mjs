// A session's drives leave nothing on its signal: that signal lives as long as the session, and a listener a drive left on
// it held the drive's whole frame (its model proxy with the request it last sent, the rollout's lines), so a session kept
// one more copy of its history for every turn it took. Real pinned app-server, scripted provider, no network.
// Without the binary this skips; with AGENTRUN_CODEX_REQUIRE_BINARY=1 (CI) a missing one fails.
import assert from 'node:assert/strict';
import { getEventListeners } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { env } from 'node:process';
import { after, test } from 'node:test';
import { memorySessionStore } from '@parcha/agentrun-kernel/testing';
import { codexAdapter } from '@parcha/agentrun-harness-codex';
import { findCodex } from '../dist/binary.js';
import { verifyCodexBinary } from '../dist/verify.js';

const binary = verifyCodexBinary(findCodex());
const problem = binary instanceof Error ? binary.message : undefined;
const skip = problem && env.AGENTRUN_CODEX_REQUIRE_BINARY !== '1' ? problem : false;
const ROOT = mkdtempSync(join(tmpdir(), 'agentrun-codex-listeners-'));
after(() => rmSync(ROOT, { recursive: true, force: true }));

const MODELS = { beforeRequest: async () => {}, afterRequest: async () => {} };
const usage = { input_tokens: 10, input_tokens_details: null, output_tokens: 2, output_tokens_details: null, total_tokens: 12 };
const sse = (n, items) => [
  { type: 'response.created', response: { id: `resp_${n}` } },
  ...items.map((item) => ({ type: 'response.output_item.done', item })),
  { type: 'response.completed', response: { id: `resp_${n}`, usage } },
].map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join('');
const say = (n) => ({ type: 'message', role: 'assistant', id: `msg_${n}`, content: [{ type: 'output_text', text: 'done' }] });

test('a session that takes several turns holds no more listeners on its signal than after its first', { skip, timeout: 120_000 }, async () => {
  let n = 0;
  const fetch = async () => new Response(sse(++n, [say(n)]), { status: 200, headers: { 'content-type': 'text/event-stream' } });
  const adapter = codexAdapter({ model: 'gpt-6-sol', provider: { origin: 'https://provider.invalid', credential: () => 'provider-secret' }, sessionsDir: mkdtempSync(join(ROOT, 'box-')), fetch });
  const spec = { key: 'step:listeners', label: 'turns', system: [], tools: [], context: 'fresh' };
  const store = memorySessionStore();
  // The session's own signal (the kernel's drive joins the caller's with its own, AbortSignal.any): each one made while it runs.
  const made = [];
  const any = AbortSignal.any;
  AbortSignal.any = (signals) => { const joined = any.call(AbortSignal, signals); made.push(joined); return joined; };
  after(() => { AbortSignal.any = any; });
  const stop = new AbortController();
  const session = await adapter.open(spec, { writer: await store.open(spec.key), models: MODELS, signal: stop.signal, onEvent: () => {} });
  const listening = () => [stop.signal, ...made].reduce((sum, signal) => sum + getEventListeners(signal, 'abort').length, 0);
  const held = [];
  for (let turn = 1; turn <= 4; turn++) {
    await session.send(`turn ${turn}`);
    const end = await session.turnEnd();
    assert.equal(end.status, 'completed', JSON.stringify(end).slice(0, 300));
    held.push(listening());
  }
  await session.close();
  assert.deepEqual(held, held.map(() => held[0]), `abort listeners on the session's signals after each turn: ${held.join(', ')}`);
});
