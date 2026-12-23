// The pinned Codex on an answer that broke off long after it began: the session's proxy ends it in words Codex does not
// ask again on, the turn fails in them, no tool call the break cut runs, and the next message goes on. A sooner break is
// asked again, as before. Codex starts a call once its item is whole, while the answer still streams: one that came whole
// before the break has run by then, once, at either age. The provider is a scripted fetch, the clock the test's: no network, no wait.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { memorySessionStore } from '@parcha/agentrun-kernel/testing';
import { codexAdapter } from '@parcha/agentrun-harness-codex';
import { findCodex } from '../dist/binary.js';
import { verifyCodexBinary } from '../dist/verify.js';
import { CLASSIC_MODEL } from './offer.mjs';

const binary = verifyCodexBinary(findCodex());
const problem = binary instanceof Error ? binary.message : undefined;
const skip = problem && process.env.AGENTRUN_CODEX_REQUIRE_BINARY !== '1' ? problem : false;
const WORDS = "The model's answer broke off after 10 minutes, before it was finished. It was not asked for again. Ask for a shorter answer or split the task.";
const usage = { input_tokens: 10, input_tokens_details: null, output_tokens: 2, output_tokens_details: null, total_tokens: 12 };
const events = (list) => list.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join('');
const begun = (n, items) => [{ type: 'response.created', response: { id: `resp_${n}` } }, ...items.map((item) => ({ type: 'response.output_item.done', item }))];
const said = (n, text) => ({ type: 'message', role: 'assistant', id: `msg_${n}`, content: [{ type: 'output_text', text }] });

const CALL = { type: 'function_call', name: 'lookup', arguments: '{"q":"x"}', call_id: 'call_1' };
const PART = [{ type: 'response.output_item.added', output_index: 1, item: { ...CALL, id: 'fc_1', arguments: '' } }, { type: 'response.function_call_arguments.delta', item_id: 'fc_1', output_index: 1, delta: CALL.arguments }];

for (const how of ['dropped', 'closed']) for (const late of [true, false]) for (const whole of [true, false]) {
  test(`an answer ${how} with ${whole ? 'a whole call' : 'a call cut short'} at ${late ? '9:31 ends the turn in words, asked once' : '9:29 is asked again'}`, { skip, timeout: 90_000 }, async (t) => {
    const now = Date.now;
    let ahead = 0;
    Date.now = () => now() + ahead;
    t.after(() => { Date.now = now; });
    const dir = mkdtempSync(join(tmpdir(), 'agentrun-codex-break-real-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    let asked = 0;
    let ran = 0;
    const adapter = codexAdapter({
      model: CLASSIC_MODEL, provider: { origin: 'https://provider.invalid', credential: () => 'provider-secret' }, price: () => 0, sessionsDir: join(dir, 'sessions'),
      fetch: async () => {
        const n = (asked += 1);
        if (n > 1) return new Response(events([...begun(n, [said(n, 'Whole.')]), { type: 'response.completed', response: { id: `resp_${n}`, usage } }]), { headers: { 'content-type': 'text/event-stream' } });
        const pieces = [events([...begun(n, [said(n, 'The first half.'), ...(whole ? [CALL] : [])]), ...(whole ? [] : PART)])];
        return new Response(new ReadableStream({ async pull(controller) {
          const piece = pieces.shift();
          if (piece) return controller.enqueue(new TextEncoder().encode(piece));
          await new Promise((resolve) => setTimeout(resolve, 500));
          ahead += late ? 571_000 : 565_000;
          if (how === 'dropped') controller.error(new TypeError('terminated'));
          else controller.close();
        } }, { highWaterMark: 0 }), { headers: { 'content-type': 'text/event-stream' } });
      },
    });
    const lookup = { name: 'lookup', description: 'Look a thing up.', inputSchema: { type: 'object', properties: { q: { type: 'string' } } }, replay: 'never', call: async () => { ran += 1; return { text: 'found' }; } };
    const store = memorySessionStore();
    const session = await adapter.open({ key: 's1', label: 'root', system: [], tools: [lookup], context: 'fresh' }, { writer: await store.open('s1'), models: { beforeRequest: async () => ({ turn: 0 }), afterRequest: async () => {} }, signal: new AbortController().signal, onEvent: () => {}, gate: async () => 'allow' });
    t.after(() => session.close());
    await session.send('go');
    const first = await session.turnEnd();
    if (!late) {
      assert.ok(asked > 1, 'Codex asked again');
      assert.equal(ran, whole ? 1 : 0);
      return;
    }
    assert.equal(asked, 1, 'asked once');
    assert.equal(first.status, 'failed', JSON.stringify(first).slice(0, 400));
    assert.ok(JSON.stringify(first).includes(WORDS), JSON.stringify(first).slice(0, 400));
    assert.equal(ran, whole ? 1 : 0, 'no call the break cut ran');
    await session.send('go on');
    assert.equal((await session.turnEnd()).status, 'completed');
    assert.equal(asked, 2);
    assert.equal(ran, whole ? 1 : 0, 'none ran after the break');
  });
}
