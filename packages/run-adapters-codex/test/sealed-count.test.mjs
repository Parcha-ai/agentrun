// Under the Codex policy, reasoning an answer sealed and the CLI carries back counts at that answer's output tokens. No
// network: the provider is a scripted fetch.
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { startModelProxy } from '@parcha/agentrun-kernel/host';
import { codexPolicy } from '../dist/host/policy.js';

const KEY = 'not-a-secret';
const MODEL = 'gpt-6.1-sol';
const REQUEST = { ...JSON.parse(readFileSync(new URL('./fixtures/responses-request-recorded.json', import.meta.url), 'utf8')), model: MODEL };

test('a carried reasoning item counts at the output of the answer that made it, not at its bytes', async (t) => {
  const item = { type: 'reasoning', id: 'rs_1', summary: [], encrypted_content: randomBytes(6_000).toString('base64') };
  const events = [{ type: 'response.output_item.done', item }, { type: 'response.completed', response: { usage: { input_tokens: 500_000, output_tokens: 250 } } }];
  const asked = [];
  const p = await startModelProxy({
    policy: codexPolicy({ model: MODEL, tools: ['lookup'] }), model: MODEL, origin: 'https://provider.invalid', credential: () => 'not-a-secret', price: () => 0.001, log: () => {},
    hooks: { beforeRequest: async (r) => { asked.push(r); return { turn: 1 }; }, afterRequest: async () => {} },
    fetch: async () => new Response(events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(''), { status: 200, headers: { 'content-type': 'text/event-stream' } }),
  }, KEY);
  t.after(() => p.close());
  const ask = async (carried) => {
    const answer = await fetch(new URL('/v1/responses', p.url), { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${KEY}`, accept: 'text/event-stream' }, body: JSON.stringify({ ...REQUEST, input: [...REQUEST.input, carried] }) });
    assert.equal(answer.status, 200, await answer.text());
    return asked.at(-1);
  };
  // Asked before any answer made it, then after: the same request.
  const unknown = await ask(item);
  const known = await ask(item);
  assert.equal(unknown.inputTokensMax - known.inputTokensMax, item.encrypted_content.length - 250);
  // By itself it counts the item at that output too.
  assert.equal(known.alone.inputTokensMax, unknown.inputTokensMax - (item.encrypted_content.length - 250));
});
