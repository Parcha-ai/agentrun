// The pinned Codex tells of a model's words under the provider's own message id, which a script's row on the host's record
// waits for (code-mode.ts note). Another id would let the row open before the words whenever Codex tells of them late. The
// pinned binary through the adapter, with a scripted Responses provider. No network.
//
// Without the binary this skips; with AGENTRUN_CODEX_REQUIRE_BINARY=1 (CI) a missing or different binary fails.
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
const ROOT = mkdtempSync(join(tmpdir(), 'agentrun-codex-words-'));
after(() => rmSync(ROOT, { recursive: true, force: true }));

const say = (id, text) => ({ type: 'message', id, role: 'assistant', content: [{ type: 'output_text', text }] });
const exec = (id, js) => ({ type: 'custom_tool_call', id: `ctc_${id}`, call_id: id, name: 'exec', input: js });
const usage = { input_tokens: 10, input_tokens_details: null, output_tokens: 2, output_tokens_details: null, total_tokens: 12 };
const sse = (n, items) => [
  { type: 'response.created', response: { id: `resp_${n}` } },
  ...items.flatMap((item, i) => [
    { type: 'response.output_item.added', output_index: i, item: item.type === 'message' ? { ...item, content: [] } : { ...item, input: '' } },
    ...(item.type === 'message' ? [{ type: 'response.output_text.delta', item_id: item.id, output_index: i, content_index: 0, delta: item.content[0].text }] : []),
    { type: 'response.output_item.done', output_index: i, item },
  ]),
  { type: 'response.completed', response: { id: `resp_${n}`, output: items, usage } },
].map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join('');

for (const model of ['gpt-6.3-astra', 'gpt-6.1-sol'])
  for (const [name, answer, want] of [['an answer after the script', [say('msg_two', 'It ran.')], ['Let me run it.', 'row call_a', 'It ran.']], ['nothing after the script', [], ['Let me run it.', 'row call_a']]])
    test(`${model}: the words before a script are told under the provider's id, and stand before its call: ${name}`, { skip, timeout: 60_000 }, async () => {
      const answers = [[say('msg_one', 'Let me run it.'), exec('call_a', 'text(1)')], answer];
      const seen = [];
      const logs = [];
      let asked = 0;
      const session = await codexAdapter({
        model,
        provider: { origin: 'https://provider.invalid', credential: () => 'provider-secret' },
        sessionsDir: mkdtempSync(join(ROOT, 'box-')),
        fetch: async () => new Response(sse(asked, answers[asked++] ?? []), { status: 200, headers: { 'content-type': 'text/event-stream' } }),
        log: (line) => logs.push(line),
      }).open({ key: 'words', label: 'words', system: ['Work.'], tools: [], context: 'fresh' }, {
        writer: await memorySessionStore().open('words'),
        models: { beforeRequest: async () => {}, afterRequest: async () => {} },
        signal: new AbortController().signal,
        onEvent: (e) => void (e.type === 'text' && seen.push(e.delta)),
        ownCalls: { opened: async (id) => void seen.push(`row ${id}`), nestedIn: () => {}, ended: async () => {} },
      });
      try {
        await session.send('go');
        assert.equal((await session.turnEnd()).status, 'completed');
      } finally {
        await session.close();
      }
      assert.equal(asked, 2, 'setup: one request for each answer');
      assert.deepEqual(seen, want);
      assert.deepEqual(logs.filter((line) => /did not wait for the words/.test(line)), [], 'the words came under the id the row waits for');
    });
