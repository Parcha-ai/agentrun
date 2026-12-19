// With clients able to attach, a drive holds on past a turn's end and tells the host of the end itself (onTurnEnd). A
// code-mode script can end while a host call it started still runs: the host is told of the end only once that call has
// settled, as it was when the drive returned. The actual pinned Codex, with a scripted model behind the local proxy: no
// credentials, no network.
import assert from 'node:assert/strict';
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
const ROOT = mkdtempSync(join(tmpdir(), 'agentrun-codex-attach-inflight-'));
after(() => rmSync(ROOT, { recursive: true, force: true }));

const MODELS = { beforeRequest: async () => {}, afterRequest: async () => {} };
const usage = { input_tokens: 10, input_tokens_details: null, output_tokens: 2, output_tokens_details: null, total_tokens: 12 };
const sse = (n, items) => [
  { type: 'response.created', response: { id: `resp_${n}` } },
  ...items.map((item) => ({ type: 'response.output_item.done', item })),
  { type: 'response.completed', response: { id: `resp_${n}`, usage } },
].map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join('');
const say = (n) => ({ type: 'message', role: 'assistant', id: `msg_${n}`, content: [{ type: 'output_text', text: 'done' }] });
/** How long the host call runs after the script that started it has ended. */
const WRITE_MS = 1_500;

test('with attach on, a turn whose script ended before the host call it started is told ended only once that call settles', { skip, timeout: 120_000 }, async (t) => {
  assert.ok(!problem, problem);
  let n = 0;
  // The script starts the write, waits on a quick read alone, and ends with the write still running.
  const script = "tools.write({ q: 'w' }); await tools.read({ q: 'r' }); text('started');";
  const fetch = async () => {
    n += 1;
    const items = n === 1 ? [{ type: 'custom_tool_call', name: 'exec', input: script, call_id: 'call_exec_1' }] : [say(n)];
    return new Response(sse(n, items), { status: 200, headers: { 'content-type': 'text/event-stream' } });
  };
  const adapter = codexAdapter({ model: 'gpt-6-sol', provider: { origin: 'https://provider.invalid', credential: () => 'provider-secret' }, sessionsDir: mkdtempSync(join(ROOT, 'box-')), fetch, attach: { graceMs: 100 } });
  let begun;
  let settledAt;
  const write = { name: 'write', description: 'Write a thing.', inputSchema: { type: 'object', properties: { q: { type: 'string' } } }, replay: 'never', call: async () => {
    begun = Date.now();
    await new Promise((resolve) => setTimeout(resolve, WRITE_MS));
    settledAt = Date.now();
    return { text: 'written' };
  } };
  const read = { name: 'read', description: 'Read a thing.', inputSchema: { type: 'object', properties: { q: { type: 'string' } } }, replay: 'safe', call: async () => ({ text: 'read' }) };
  const spec = { key: 's1', label: 'root', system: [], tools: [write, read], context: 'fresh' };
  const store = memorySessionStore();
  const a = await adapter.open(spec, { writer: await store.open('s1'), models: MODELS, signal: new AbortController().signal, onEvent: () => {}, gate: async () => 'allow' });
  t.after(() => a.close());
  await a.send('Write a thing, do not wait.');
  const end = await a.turnEnd();
  const endedAt = Date.now();
  assert.equal(end.status, 'completed', JSON.stringify(end));
  assert.ok(begun !== undefined, 'the script started the write');
  assert.ok(settledAt !== undefined && settledAt <= endedAt, `the turn was told ended ${settledAt === undefined ? 'with the write still running' : `${settledAt - endedAt} ms before the write settled`}`);
});
