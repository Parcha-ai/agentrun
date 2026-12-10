// Codex keeps each item of an answer in its history as the item completes, before the stream's `response.completed`, and
// sends the same turn's request again when the stream is cut (codex-rs `handle_output_item_done`, `responses_retry.rs`).
// The retry then reaches the session's model proxy ending on the cut answer's reasoning and message. The proxy drops them
// (`withoutCutAnswer`), so the provider is asked exactly what it was asked before the cut, and the turn's answer is the
// retried one alone: the cut answer's message, which Codex already reported as said, is not said twice.
//
// On the pinned binary; skips without it (AGENTRUN_CODEX_REQUIRE_BINARY=1 fails). No network.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { memorySessionStore } from '@parcha/agentrun-kernel/testing';
import { codexAdapter } from '@parcha/agentrun-harness-codex';
import { findCodex } from '../dist/binary.js';
import { verifyCodexBinary } from '../dist/verify.js';

const binary = verifyCodexBinary(findCodex());
const problem = binary instanceof Error ? binary.message : undefined;
const skip = problem && process.env.AGENTRUN_CODEX_REQUIRE_BINARY !== '1' ? problem : false;
const ROOT = mkdtempSync(join(tmpdir(), 'agentrun-codex-cut-'));
after(() => rmSync(ROOT, { recursive: true, force: true }));

const usage = { input_tokens: 10, input_tokens_details: null, output_tokens: 2, output_tokens_details: null, total_tokens: 12 };
const exec = (callId, js) => ({ type: 'custom_tool_call', name: 'exec', input: js, call_id: callId });
const message = (id, text) => ({ type: 'message', id, role: 'assistant', status: 'completed', content: [{ type: 'output_text', text, annotations: [] }] });
const stream = (events) => events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join('');
const CUT_TEXT = 'Paris, as far as I recall.';
const RETRIED_TEXT = 'The capital of France is Paris.';
// The first answer: its reasoning and its message each complete, then the stream ends with no `response.completed`.
const CUT = stream([
  { type: 'response.created', response: { id: 'resp_cut' } },
  { type: 'response.output_item.done', item: { type: 'reasoning', id: 'rs_cut', summary: [], encrypted_content: 'enc-cut' } },
  { type: 'response.output_item.done', item: message('msg_cut', CUT_TEXT) },
]);
const WHOLE = stream([
  { type: 'response.created', response: { id: 'resp_whole' } },
  { type: 'response.output_item.done', item: message('msg_whole', RETRIED_TEXT) },
  { type: 'response.completed', response: { id: 'resp_whole', usage } },
]);

test('a turn whose answer stream was cut after its message completed is asked again as first sent, and answers once, with the retried answer', { skip, timeout: 180_000 }, async (t) => {
  const sent = [];
  const fetch = async (_url, init) => {
    sent.push(JSON.parse(init.body));
    return new Response(sent.length === 1 ? CUT : WHOLE, { status: 200, headers: { 'content-type': 'text/event-stream' } });
  };
  const adapter = codexAdapter({ model: 'gpt-6-luna', provider: { origin: 'https://provider.invalid', credential: () => 'provider-secret' }, price: () => 0.001, sessionsDir: join(mkdtempSync(join(ROOT, 'run-')), 'sessions'), fetch });
  const store = memorySessionStore();
  const events = [];
  const models = { beforeRequest: async () => ({ turn: 0 }), afterRequest: async () => {} };
  const session = await adapter.open({ key: 's1', label: 'root', system: ['Answer in one sentence.'], tools: [], context: 'fresh' }, { writer: await store.open('s1'), models, signal: new AbortController().signal, onEvent: (event) => events.push(event) });
  t.after(() => session.close());
  await session.send('What is the capital of France?');
  const outcome = await session.turnEnd();

  assert.deepEqual(outcome, { status: 'completed' });
  assert.equal(sent.length, 2, 'the cut answer was asked for again once');
  assert.deepEqual(sent[1].input, sent[0].input, 'the retry reaches the provider as the request before the cut');
  assert.ok(!sent[1].input.some((item) => item.role === 'assistant' || item.type === 'reasoning'), 'with none of the cut answer');
  const said = (await store.read('s1')).flatMap((record) => JSON.stringify(record).match(/"role":"assistant","text":"[^"]*"/g) ?? []);
  assert.deepEqual(said, [`"role":"assistant","text":"${RETRIED_TEXT}"`], 'one answer in the session: the retried one, never the cut one too');
});

test('a cut answer takes back only its own words: what an earlier answer said before a script that only printed stays', { skip, timeout: 180_000 }, async (t) => {
  // MUTATION: the answer's start moved on only at a host call or a user message: the print-only script makes no host call,
  // so the cut answer's retry takes back the earlier answer's message too, and the session holds the retried answer alone.
  const SAID_FIRST = 'Let me work that out.';
  const answers = [
    stream([
      { type: 'response.created', response: { id: 'resp_first' } },
      { type: 'response.output_item.done', item: message('msg_first', SAID_FIRST) },
      { type: 'response.output_item.done', item: exec('call_print', "text('printed ' + (40 + 2));") },
      { type: 'response.completed', response: { id: 'resp_first', usage } },
    ]),
    stream([
      { type: 'response.created', response: { id: 'resp_cut' } },
      { type: 'response.output_item.done', item: message('msg_cut', CUT_TEXT) },
    ]),
    WHOLE,
  ];
  const sent = [];
  const fetch = async (_url, init) => {
    sent.push(JSON.parse(init.body));
    return new Response(answers[sent.length - 1] ?? WHOLE, { status: 200, headers: { 'content-type': 'text/event-stream' } });
  };
  const adapter = codexAdapter({ model: 'gpt-6-luna', provider: { origin: 'https://provider.invalid', credential: () => 'provider-secret' }, price: () => 0.001, sessionsDir: join(mkdtempSync(join(ROOT, 'run-')), 'sessions'), fetch });
  const store = memorySessionStore();
  const models = { beforeRequest: async () => ({ turn: 0 }), afterRequest: async () => {} };
  const session = await adapter.open({ key: 's2', label: 'root', system: ['Answer in one sentence.'], tools: [], context: 'fresh' }, { writer: await store.open('s2'), models, signal: new AbortController().signal, onEvent: () => {} });
  t.after(() => session.close());
  await session.send('What is the capital of France?');
  const outcome = await session.turnEnd();

  assert.deepEqual(outcome, { status: 'completed' });
  assert.equal(sent.length, 3, 'the script ran, its answer was cut once and asked for again');
  assert.ok(JSON.stringify(sent[1].input).includes('printed 42'), 'the second answer was asked after the script printed');
  assert.deepEqual(sent[2].input, sent[1].input, 'the retry reaches the provider as the request before the cut');
  const said = (await store.read('s2')).flatMap((record) => JSON.stringify(record).match(/"role":"assistant","text":"[^"]*"/g) ?? []);
  assert.deepEqual(said, [`"role":"assistant","text":"${SAID_FIRST}\\n\\n${RETRIED_TEXT}"`], 'the first answer\'s words and the retried answer, never the cut one');
});
