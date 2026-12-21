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

/** A session with attach on whose first turn's script starts a `write` it does not wait for (it waits on a quick read
 *  alone) and ends with the write still running, then says done. `write.calls`: its runs; `write.settledAt`: when the
 *  last one settled. `booked`: each model request's booking; `requests()`: the model requests made. */
async function unawaitedWrite(t) {
  let n = 0;
  const script = "tools.write({ q: 'w' }); await tools.read({ q: 'r' }); text('started');";
  const fetch = async () => {
    n += 1;
    const items = n === 1 ? [{ type: 'custom_tool_call', name: 'exec', input: script, call_id: 'call_exec_1' }] : [say(n)];
    return new Response(sse(n, items), { status: 200, headers: { 'content-type': 'text/event-stream' } });
  };
  const adapter = codexAdapter({ model: 'gpt-6-sol', provider: { origin: 'https://provider.invalid', credential: () => 'provider-secret' }, price: (_model, u) => (u.input + u.output) / 1e6, sessionsDir: mkdtempSync(join(ROOT, 'box-')), fetch, attach: { graceMs: 100 } });
  const write = { name: 'write', description: 'Write a thing.', inputSchema: { type: 'object', properties: { q: { type: 'string' } } }, replay: 'never', calls: 0, settledAt: undefined, call: async () => {
    write.calls += 1;
    await new Promise((resolve) => setTimeout(resolve, WRITE_MS));
    write.settledAt = Date.now();
    return { text: 'written-once' };
  } };
  const read = { name: 'read', description: 'Read a thing.', inputSchema: { type: 'object', properties: { q: { type: 'string' } } }, replay: 'safe', call: async () => {
    // The script ends once this read settles: hold it until the write it did not wait for has reached the host.
    for (let i = 0; i < 250 && write.calls === 0; i += 1) await new Promise((resolve) => setTimeout(resolve, 20));
    return { text: 'read' };
  } };
  const spec = { key: 's1', label: 'root', system: [], tools: [write, read], context: 'fresh' };
  const store = memorySessionStore();
  const booked = [];
  const events = [];
  const models = { beforeRequest: async () => {}, afterRequest: async (usage) => void booked.push(usage.usd) };
  const a = await adapter.open(spec, { writer: await store.open('s1'), models, signal: new AbortController().signal, onEvent: (e) => events.push(e), gate: async () => 'allow' });
  t.after(() => a.close());
  return { a, store, write, booked, events, requests: () => n };
}

test('with attach on, a turn whose script ended before the host call it started is told ended only once that call settles', { skip, timeout: 120_000 }, async (t) => {
  assert.ok(!problem, problem);
  const s = await unawaitedWrite(t);
  await s.a.send('Write a thing, do not wait.');
  const end = await s.a.turnEnd();
  const endedAt = Date.now();
  assert.equal(end.status, 'completed', JSON.stringify(end));
  assert.ok(s.write.calls > 0, 'the script started the write');
  const { settledAt } = s.write;
  assert.ok(settledAt !== undefined && settledAt <= endedAt, `the turn was told ended ${settledAt === undefined ? 'with the write still running' : `${settledAt - endedAt} ms before the write settled`}`);
});

test('with attach on, a host call that settles after its script ended runs once, its outcome is recorded once, and each model request is booked once', { skip, timeout: 120_000 }, async (t) => {
  assert.ok(!problem, problem);
  const s = await unawaitedWrite(t);
  await s.a.send('Write a thing, do not wait.');
  assert.equal((await s.a.turnEnd()).status, 'completed');
  // Past the call's own time: nothing runs it again.
  await new Promise((resolve) => setTimeout(resolve, WRITE_MS + 500));
  assert.equal(s.write.calls, 1, 'the call ran once');
  const carrying = (await s.store.read('s1')).filter((r) => JSON.stringify(r).includes('written-once'));
  assert.deepEqual(carrying.map((r) => [r.kind, r.data?.status, r.data?.output]), [['kernel.end', 'completed', 'written-once']], "its outcome is in the session's records once, as its step's end");
  assert.equal(s.booked.length, s.requests(), `${s.booked.length} bookings for ${s.requests()} model requests`);
  assert.equal(s.events.filter((e) => e.type === 'turn_end').length, 1, 'one turn end');
});
