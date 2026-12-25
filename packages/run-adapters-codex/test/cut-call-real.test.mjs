// A tool call whose arguments break off is never run: the actual pinned Codex, its model a scripted fetch behind the
// local proxy. The arguments, or the script that makes the call, end inside a string or right after the last one, and the
// answer says it finished or that it reached its output limit. No provider credentials, external network or paid request.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import { codexAdapter } from '@parcha/agentrun-harness-codex';
import { memorySessionStore } from '@parcha/agentrun-kernel/testing';
import { findCodex } from '../dist/binary.js';
import { verifyCodexBinary } from '../dist/verify.js';

const binary = verifyCodexBinary(findCodex());
const problem = binary instanceof Error ? binary.message : undefined;
const skip = problem && process.env.AGENTRUN_CODEX_REQUIRE_BINARY !== '1' ? problem : false;
const ARGS = JSON.stringify({ path: 'a.txt', content: 'line one\nline two' });
const CUTS = { 'inside a string': ARGS.slice(0, ARGS.indexOf('e two')), 'after the last string': ARGS.slice(0, -1) };
const usage = { input_tokens: 10, input_tokens_details: null, output_tokens: 2, output_tokens_details: null, total_tokens: 12 };
const FORMS = {
  call: { model: 'gpt-5.5', field: 'arguments', delta: 'response.function_call_arguments.delta', item: { type: 'function_call', name: 'write' }, whole: ARGS, cut: (args) => args },
  script: { model: 'gpt-6.1-sol', field: 'input', delta: 'response.custom_tool_call_input.delta', item: { type: 'custom_tool_call', name: 'exec' }, whole: `text(await tools.write(${ARGS}))`, cut: (args) => `text(await tools.write(${args}` },
};

/** One turn whose first answer is `form`'s item with `sent`, in pieces, then its end; every later answer is text. */
async function turnOf(t, form, sent, limit) {
  const dir = mkdtempSync(join(tmpdir(), 'agentrun-codex-cut-call-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const asked = [];
  const adapter = codexAdapter({
    model: form.model, provider: { origin: 'https://provider.invalid', credential: () => 'provider-secret' }, price: () => 0, sessionsDir: join(dir, 'sessions'),
    fetch: async (_url, init) => {
      asked.push(JSON.parse(init.body));
      const id = `r${asked.length}`;
      const call = asked.length === 1;
      const item = call ? { ...form.item, id: `c_${id}`, call_id: `call_${id}`, [form.field]: sent } : { type: 'message', role: 'assistant', id: `m_${id}`, content: [{ type: 'output_text', text: 'done' }] };
      const events = [
        { type: 'response.created', response: { id } },
        { type: 'response.output_item.added', output_index: 0, item: call ? { ...item, [form.field]: '' } : { ...item, content: [] } },
        ...(call ? sent.match(/[^]{1,9}/g).map((delta) => ({ type: form.delta, item_id: item.id, output_index: 0, delta })) : [{ type: 'response.output_text.delta', item_id: item.id, output_index: 0, content_index: 0, delta: 'done' }]),
        { type: 'response.output_item.done', output_index: 0, item },
        call && limit ? { type: 'response.incomplete', response: { id, status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' }, usage } } : { type: 'response.completed', response: { id, usage } },
      ];
      // Every event is a chunk of its own, and the last one waits: the CLI has the whole item before the answer's end.
      const body = ReadableStream.from((async function* () {
        for (const event of events) {
          if (event === events.at(-1)) await wait(500);
          yield new TextEncoder().encode(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
        }
      })());
      return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
    },
  });
  const ran = [];
  const write = { name: 'write', description: 'Write a file.', inputSchema: { type: 'object', properties: { path: { type: 'string' }, content: { type: 'string' } }, required: ['path', 'content'] }, replay: 'never', call: async (given) => { ran.push(given); return { text: 'written' }; } };
  const session = await adapter.open({ key: 's1', label: 'root', system: [], tools: [write], context: 'fresh' }, {
    writer: await memorySessionStore().open('s1'), signal: new AbortController().signal, onEvent: () => {}, gate: async () => 'allow',
    models: { beforeRequest: async () => ({ turn: 0 }), afterRequest: async () => {} },
  });
  t.after(() => session.close());
  await session.send('go');
  const end = await session.turnEnd();
  assert.equal(end.status, 'completed', JSON.stringify(end));
  return { ran, asked };
}

for (const [name, form] of Object.entries(FORMS)) {
  // At the output limit too: it shows that the CLI had the item before the answer's end, so the cut ones below were its to refuse.
  for (const limit of [false, true]) test(`a ${name} that came whole runs once, its answer ${limit ? 'at its output limit' : 'finished'}`, { skip, timeout: 60_000 }, async (t) => {
    const { ran } = await turnOf(t, form, form.whole, limit);
    assert.deepEqual(ran, [JSON.parse(ARGS)]);
  });
  for (const [where, args] of Object.entries(CUTS)) for (const limit of [false, true]) {
    test(`a ${name} whose arguments end ${where} is not run, its answer ${limit ? 'at its output limit: the turn ends' : 'finished: the model is asked again'}`, { skip, timeout: 60_000 }, async (t) => {
      const { ran, asked } = await turnOf(t, form, form.cut(args), limit);
      assert.deepEqual(ran, []);
      assert.equal(asked.length, limit ? 1 : 2);
    });
  }
}
