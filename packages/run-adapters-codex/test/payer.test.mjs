// A conversation whose payer changes between turns: OpenAI opens an answer's sealed reasoning only for the organization
// it was made under, and refuses a request that carries another's. The provider here is a scripted fetch behind the local
// proxy, so what is read is the request as OpenAI would get it, from the stand-in and from the pinned Codex.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { memorySessionStore } from '@parcha/agentrun-kernel/testing';
import { codexAdapter } from '@parcha/agentrun-harness-codex';
import { findCodex } from '../dist/binary.js';
import { payerAt, withoutOthers } from '../dist/payer.js';
import { verifyCodexBinary } from '../dist/verify.js';
import { CLASSIC_MODEL } from './offer.mjs';

const binary = verifyCodexBinary(findCodex());
const problem = binary instanceof Error ? binary.message : undefined;
const skip = problem && process.env.AGENTRUN_CODEX_REQUIRE_BINARY !== '1' ? problem : false;
process.env.AGENTRUN_CODEX_STANDIN = '1';
const FAKE = fileURLToPath(new URL('./fake-app-server.mjs', import.meta.url));

const sealed = (content) => JSON.stringify({ type: 'response_item', payload: { type: 'reasoning', summary: [], encrypted_content: content } });
/** What of `contents` a request on `payer` would still send, after a drive read `records` and thread `thread`'s `lines`. */
function sent(payer, records, thread, lines, contents) {
  const session = { payer, others: new Set() };
  payerAt(session, records, thread, lines);
  return withoutOthers(contents.map((content) => ({ type: 'reasoning', encrypted_content: content })), session.others).map((item) => item.encrypted_content);
}

test('each line of a thread is its payer\'s from the record that names it on, one written before the thread was started pays for its first, and lines no record covers are nobody\'s', () => {
  const lines = ['{"type":"session_meta","payload":{}}', sealed('one'), sealed('two'), sealed('three')];
  const all = ['one', 'two', 'three'];
  const plan = { payer: 'plan', threadId: null, lines: 0 };
  const key = { payer: 'key', threadId: 't', lines: 2 };
  assert.deepEqual(sent('plan', [plan, key], 't', lines, all), ['one']);
  assert.deepEqual(sent('key', [plan, key], 't', lines, all), ['two', 'three']);
  assert.deepEqual(sent('plan', [plan, key, { payer: 'plan', threadId: 't', lines: 3 }], 't', lines, all), ['one', 'three']);
  assert.deepEqual(sent('key', [plan, key], 'later', lines, all), all, 'a thread started since the last record is its payer\'s whole');
  assert.deepEqual(sent('plan', [], 't', lines, all), []);
  const compacted = JSON.stringify({ type: 'compacted', payload: { message: '', replacement_history: [{ type: 'reasoning', encrypted_content: 'one' }] } });
  assert.deepEqual(sent('key', [plan], 't', [lines[0], compacted], ['one', 'other']), ['other']);
});

test('a record is written where the payer is not the last one\'s, and only there', () => {
  const at = (payer, records, thread, lines) => payerAt({ payer, others: new Set() }, records, thread, lines);
  const first = at('plan', [], undefined, []);
  assert.deepEqual(first, { payer: 'plan', threadId: null, lines: 0 });
  assert.equal(at('plan', [first], 't', ['a', 'b']), undefined);
  assert.deepEqual(at('key', [first], 't', ['a', 'b']), { payer: 'key', threadId: 't', lines: 2 });
});

const usage = { input_tokens: 10, input_tokens_details: null, output_tokens: 2, output_tokens_details: null, total_tokens: 12 };
const sse = (n, items) => [
  { type: 'response.created', response: { id: `resp_${n}` } },
  ...items.flatMap((item) => [...(item.type === 'message' ? [{ type: 'response.output_text.delta', item_id: item.id, delta: item.content[0].text }] : []), { type: 'response.output_item.done', item }]),
  { type: 'response.completed', response: { id: `resp_${n}`, usage } },
].map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join('');

for (const [codex, options] of [['the stand-in', { standIn: { command: process.execPath, args: [FAKE], env: { FAKE_CODEX_MODEL: 'responses' } } }], ['the pinned Codex', { skip }]]) {
  test(`${codex}: a turn on another payer sends the whole conversation but the reasoning sealed under the first; back on the first, its own again and not the other's`, { skip: options.skip ?? false, timeout: 90_000 }, async (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'agentrun-codex-payer-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const seen = [];
    const store = memorySessionStore();
    /** One claim's turn, on `payer`; what its one request sent. */
    const turn = async (payer, text) => {
      const adapter = codexAdapter({
        model: CLASSIC_MODEL, price: () => 0, sessionsDir: join(dir, 'sessions'), ...(options.standIn ? { standIn: options.standIn } : {}),
        provider: { origin: 'https://provider.invalid', credential: () => 'provider-secret', ...(payer ? { payer } : {}) },
        fetch: async (_url, init) => {
          const n = seen.push(JSON.parse(init.body));
          return new Response(sse(n, [
            { type: 'reasoning', id: `rs_${n}`, summary: [], encrypted_content: `sealed-${n}` },
            { type: 'message', role: 'assistant', id: `msg_${n}`, content: [{ type: 'output_text', text: `answer ${n}` }] },
          ]), { status: 200, headers: { 'content-type': 'text/event-stream' } });
        },
      });
      const session = await adapter.open({ key: 's1', label: 'root', system: [], tools: [], context: 'fresh' }, { writer: await store.open('s1'), models: { beforeRequest: async () => ({ turn: 0 }), afterRequest: async () => {} }, signal: new AbortController().signal, onEvent: () => {} });
      await session.send(text);
      const outcome = await session.turnEnd();
      await session.close();
      assert.equal(outcome.status, 'completed', JSON.stringify(outcome));
      const input = JSON.stringify(seen.at(-1).input);
      return { sealed: [...input.matchAll(/sealed-\d/g)].map(([one]) => one), said: [...input.matchAll(/(?:ask|answer) \d/g)].map(([one]) => one) };
    };
    assert.deepEqual(await turn('plan', 'ask 1'), { sealed: [], said: ['ask 1'] });
    assert.deepEqual(await turn('plan', 'ask 2'), { sealed: ['sealed-1'], said: ['ask 1', 'answer 1', 'ask 2'] });
    assert.deepEqual(await turn('key', 'ask 3'), { sealed: [], said: ['ask 1', 'answer 1', 'ask 2', 'answer 2', 'ask 3'] });
    assert.deepEqual(await turn('key', 'ask 4'), { sealed: ['sealed-3'], said: ['ask 1', 'answer 1', 'ask 2', 'answer 2', 'ask 3', 'answer 3', 'ask 4'] });
    assert.deepEqual((await turn('plan', 'ask 5')).sealed, ['sealed-1', 'sealed-2']);
    assert.deepEqual((await turn(undefined, 'ask 6')).sealed, ['sealed-1', 'sealed-2', 'sealed-3', 'sealed-4', 'sealed-5'], 'a session whose payer never changes keeps all of it');
  });
}
