// Codex keeps each item of an answer in its history as the item completes, before the stream's end event, and sends the
// request again when the stream breaks off. That request reaches the session's model proxy ending on the broken answer's
// own items, which the proxy drops, so the provider is asked exactly what it was asked before; and the words Codex had
// already reported for the broken answer are taken back, so the turn says the answer asked again alone.
//
// On the pinned binary; skips without it (AGENTRUN_CODEX_REQUIRE_BINARY=1 fails). No network.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { memorySessionStore } from '@parcha/agentrun-kernel/testing';
import { codexAdapter } from '@parcha/agentrun-harness-codex';
import { CLASSIC, CODE, ROOT as MAIN, skip, spawn, words, world } from './children-world.mjs';

const ROOT = mkdtempSync(join(tmpdir(), 'agentrun-codex-broke-'));
after(() => rmSync(ROOT, { recursive: true, force: true }));

const usage = { input_tokens: 10, input_tokens_details: null, output_tokens: 2, output_tokens_details: null, total_tokens: 12 };
const stream = (events) => events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join('');
const message = (id, text) => ({ type: 'message', id, role: 'assistant', status: 'completed', content: [{ type: 'output_text', text, annotations: [] }] });
const exec = (callId) => ({ type: 'custom_tool_call', name: 'exec', input: "text('printed ' + (40 + 2));", call_id: callId });
const reasoning = { type: 'reasoning', id: 'rs_broke', summary: [], encrypted_content: 'enc-broke' };
const search = { type: 'web_search_call', id: 'ws_broke', status: 'completed', action: { type: 'search', query: 'capital of France' } };
const created = { type: 'response.created', response: { id: 'resp' } };
const done = (item) => ({ type: 'response.output_item.done', item });
/** An answer's stream: its items, then `end`, its end event; with none, it breaks off there. */
const answer = (items, end) => stream([created, ...items.map(done), ...(end ? [end] : [])]);
const completed = (extra = {}) => ({ type: 'response.completed', response: { id: 'resp', usage, ...extra } });
const FIRST = 'Let me work that out.';
const BROKEN = 'Paris, as far as I recall.';
const RETRIED = 'The capital of France is Paris.';
const BROKE = answer([reasoning, message('msg_broke', BROKEN)]);
const WHOLE = answer([message('msg_whole', RETRIED)], completed());
/** The provider can't be reached: no answer starts. */
const UNREACHED = Symbol('unreached');

/** One turn whose requests get `answers` in order, then WHOLE. */
async function turnOn(t, answers, { opened = () => {}, tools = [], ...options } = {}) {
  const sent = [];
  const booked = [];
  const fetch = async (_url, init) => {
    sent.push(JSON.parse(init.body));
    const next = answers[sent.length - 1] ?? WHOLE;
    if (next === UNREACHED) throw new TypeError('fetch failed');
    return new Response(typeof next === 'function' ? next(init.signal) : next, { status: 200, headers: { 'content-type': 'text/event-stream' } });
  };
  const adapter = codexAdapter({ model: 'gpt-6-luna', provider: { origin: 'https://provider.invalid', credential: () => 'provider-secret' }, price: () => 0.001, sessionsDir: join(mkdtempSync(join(ROOT, 'run-')), 'sessions'), fetch, ...options });
  const store = memorySessionStore();
  const events = [];
  const models = { beforeRequest: async () => ({ turn: 0 }), afterRequest: async (used) => void booked.push(used) };
  const session = await adapter.open({ key: 's1', label: 'root', system: ['Answer in one sentence.'], tools, context: 'fresh' }, { writer: await store.open('s1'), models, signal: new AbortController().signal, onEvent: (event) => events.push(event) });
  t.after(() => session.close());
  opened(session);
  await session.send('What is the capital of France?');
  const outcome = await session.turnEnd();
  const records = JSON.stringify(await store.read('s1'));
  const said = [...records.matchAll(/"type":"message","role":"assistant","text":("(?:[^"\\]|\\.)*")/g)].map((found) => JSON.parse(found[1]));
  return { outcome, sent, booked, events, said };
}
const OPTIONS = { skip, timeout: 120_000 };

test('a turn whose answer broke off after its message completed is asked again as first sent, and answers once', OPTIONS, async (t) => {
  const { outcome, sent, said } = await turnOn(t, [BROKE]);
  assert.deepEqual(outcome, { status: 'completed' });
  assert.equal(sent.length, 2);
  assert.deepEqual(sent[1].input, sent[0].input);
  assert.deepEqual(said, [RETRIED]);
});

test('a turn whose answer broke off in the middle of its message says the retried answer alone', OPTIONS, async (t) => {
  const half = stream([created, { type: 'response.output_item.added', output_index: 0, item: { ...message('msg_half', 'x'), content: [] } }, { type: 'response.output_text.delta', item_id: 'msg_half', output_index: 0, content_index: 0, delta: 'Paris, as' }]);
  const { outcome, sent, said, events } = await turnOn(t, [half]);
  assert.deepEqual(outcome, { status: 'completed' });
  assert.deepEqual(sent[1].input, sent[0].input);
  assert.deepEqual(said, [RETRIED]);
  // What streamed live was heard before the stream broke off, and stays heard.
  assert.ok(events.some((event) => event.type === 'text' && event.delta === 'Paris, as'));
});

test('an answer that ends in response.failed after its message completed is asked again the same way', OPTIONS, async (t) => {
  const failed = { type: 'response.failed', response: { id: 'resp', status: 'failed', error: { code: 'server_error', message: 'The server had an error.' } } };
  const { outcome, sent, said } = await turnOn(t, [answer([message('msg_broke', BROKEN)], failed)]);
  assert.deepEqual(outcome, { status: 'completed' });
  assert.deepEqual(sent[1].input, sent[0].input);
  assert.deepEqual(said, [RETRIED]);
});

test('an answer that breaks off twice is asked a third time as first sent, and answers once', OPTIONS, async (t) => {
  const { sent, said } = await turnOn(t, [BROKE, answer([message('msg_again', 'Paris.')])]);
  assert.equal(sent.length, 3);
  assert.deepEqual(sent[2].input, sent[0].input);
  assert.deepEqual(said, [RETRIED]);
});

test('an answer that broke off after a web search is asked again without the search too', OPTIONS, async (t) => {
  const { sent, said } = await turnOn(t, [answer([search, message('msg_broke', BROKEN)])], { webSearch: 'live' });
  assert.deepEqual(sent[1].input, sent[0].input);
  assert.deepEqual(said, [RETRIED]);
});

test('a broken answer takes back only its own words: what an earlier answer said before a script that only printed stays', OPTIONS, async (t) => {
  const { sent, said } = await turnOn(t, [answer([message('msg_first', FIRST), exec('call_print')], completed()), BROKE]);
  assert.equal(sent.length, 3);
  assert.ok(JSON.stringify(sent[1].input).includes('printed 42'), 'the second answer was asked after the script printed');
  assert.deepEqual(sent[2].input, sent[1].input);
  assert.deepEqual(said, [`${FIRST}\n\n${RETRIED}`]);
});

test('after an answer that ended whole on a message the turn goes on from, only the broken one that follows is dropped and taken back', OPTIONS, async (t) => {
  // `end_turn: false`: Codex asks again with the whole answer's message at the end. The broken answer says the same words.
  const { sent, said } = await turnOn(t, [answer([message('msg_first', FIRST)], completed({ end_turn: false })), answer([message('msg_same', FIRST)])]);
  assert.equal(sent.length, 3);
  assert.deepEqual(sent[2].input, sent[1].input);
  assert.deepEqual(said, [`${FIRST}\n\n${RETRIED}`]);
});

test('an answer that ended whole, then a request ending on it, is sent unchanged', OPTIONS, async (t) => {
  const { sent, said } = await turnOn(t, [answer([message('msg_first', FIRST)], completed({ end_turn: false }))]);
  assert.equal(sent.length, 2);
  assert.equal(sent[1].input.at(-1).role, 'assistant');
  assert.equal(sent[1].input.at(-1).content[0].text, FIRST);
  assert.deepEqual(said, [`${FIRST}\n\n${RETRIED}`]);
});

test('an earlier answer keeps its words when a later request could not reach the provider', OPTIONS, async (t) => {
  const { outcome, said } = await turnOn(t, [answer([message('msg_first', FIRST), exec('call_print')], completed()), UNREACHED, UNREACHED, UNREACHED, UNREACHED, UNREACHED]);
  assert.deepEqual(outcome, { status: 'completed' });
  assert.deepEqual(said, [`${FIRST}\n\n${RETRIED}`]);
});

test('a broken answer that had made a call is not asked again: Codex goes on from its output, and its words stay', OPTIONS, async (t) => {
  const { sent, said } = await turnOn(t, [answer([message('msg_first', FIRST), exec('call_print')])]);
  assert.equal(sent.length, 2);
  assert.deepEqual(sent[1].input.slice(-3).map((item) => item.type), ['message', 'custom_tool_call', 'custom_tool_call_output']);
  assert.deepEqual(said, [`${FIRST}\n\n${RETRIED}`]);
});

test('an answer cut at its output limit ends the turn with its text kept', OPTIONS, async (t) => {
  const incomplete = { type: 'response.incomplete', response: { id: 'resp', status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' }, usage } };
  // Its words reach Codex before the stop does, as a long answer's do.
  const words = stream([created, { type: 'response.output_item.added', output_index: 0, item: { ...message('msg_cut', BROKEN), content: [] } }, { type: 'response.output_text.delta', item_id: 'msg_cut', output_index: 0, content_index: 0, delta: BROKEN }, done(message('msg_cut', BROKEN))]);
  const cut = () => new ReadableStream({
    async start(controller) {
      controller.enqueue(new TextEncoder().encode(words));
      await new Promise((resolve) => setTimeout(resolve, 1_000));
      controller.enqueue(new TextEncoder().encode(stream([incomplete])));
      controller.close();
    },
  });
  const { outcome, sent, said, events } = await turnOn(t, [cut]);
  assert.deepEqual(outcome, { status: 'completed' });
  assert.equal(sent.length, 1);
  assert.equal(events.find((event) => event.type === 'turn_end').stopReason, 'length');
  assert.deepEqual(said, [BROKEN]);
});

test('the broken request and the one sent again are each booked once', OPTIONS, async (t) => {
  const { booked } = await turnOn(t, [BROKE]);
  assert.deepEqual(booked.map((one) => one.usd), [null, 0.001]);
});

// A person's message while an answer streams stops that answer, and the next request holds its words and the message: it
// goes on from them, so they stay said, whatever becomes of that request.
test('an answer a message stopped keeps its words when the request with the message could not reach the provider', OPTIONS, async (t) => {
  let session;
  const stopped = (signal) => new ReadableStream({
    start(controller) {
      signal.addEventListener('abort', () => controller.error(signal.reason), { once: true });
      controller.enqueue(new TextEncoder().encode(stream([created, done(message('msg_first', FIRST))])));
      setTimeout(() => void session.steer('And of Spain?', 'steer-1'), 500);
    },
  });
  const { sent, said } = await turnOn(t, [stopped, UNREACHED, UNREACHED, UNREACHED, UNREACHED, UNREACHED], { opened: (one) => (session = one) });
  assert.equal(sent[1].input.at(-1).content[0].text, 'And of Spain?');
  assert.deepEqual(said, [`${FIRST}\n\n${RETRIED}`]);
});

// A script that yielded goes on while the next answer streams. Its next call sets aside what the model has said, that
// answer's words among them.
test("a broken answer's words go too where a running script's call had set them aside", OPTIONS, async (t) => {
  let release;
  const held = new Promise((resolve) => (release = resolve));
  let called;
  const again = new Promise((resolve) => (called = resolve));
  const lookup = { name: 'lookup', description: 'Look a thing up.', inputSchema: { type: 'object', properties: { q: { type: 'string' } } }, replay: 'safe', call: async ({ q }) => {
    if (q === 'one') await held;
    else called();
    return { text: 'found' };
  } };
  const script = { type: 'custom_tool_call', name: 'exec', call_id: 'call_run', input: '// @exec: {"yield_time_ms": 200}\nawait tools.lookup({ q: "one" });\nawait tools.lookup({ q: "two" });' };
  const broke = () => new ReadableStream({
    async start(controller) {
      controller.enqueue(new TextEncoder().encode(stream([created, done(message('msg_broke', BROKEN))])));
      await new Promise((resolve) => setTimeout(resolve, 500));
      release();
      await again;
      await new Promise((resolve) => setTimeout(resolve, 500));
      controller.close();
    },
  });
  const { sent, said } = await turnOn(t, [answer([message('msg_first', FIRST), script], completed()), broke], { tools: [lookup] });
  assert.deepEqual(sent[2].input, sent[1].input);
  assert.ok(said.some((text) => text.includes(FIRST)));
  assert.ok(!said.some((text) => text.includes(BROKEN)), JSON.stringify(said));
});

/** A turn whose sub-agent's first answer breaks off. */
async function withSubagent(t, model) {
  const w = world(t, model, async (who, k) => {
    if (who === MAIN) return [k === 0 ? spawn('child_a') : words(`main ${k}`)];
    return k === 0 ? Object.assign([words('half an answer')], { broken: true }) : [words('child done')];
  });
  const session = await w.open_();
  await session.send('go');
  const end = await session.turnEnd();
  const child = w.bodies.filter((one) => one.who !== MAIN).map((one) => one.body);
  const parent = w.bodies.filter((one) => one.who === MAIN).map((one) => one.body);
  await session.close();
  return { w, end, child, parent };
}

for (const model of [CODE, CLASSIC]) {
  test(`${model}: a turn with sub-agents: a sub-agent's broken answer changes nothing in its parent's requests, each booked once`, OPTIONS, async (t) => {
    const { w, end, child, parent } = await withSubagent(t, model);
    assert.equal(end.status, 'completed', JSON.stringify(end));
    assert.equal(child.length, 2);
    assert.ok(parent.length >= 2);
    for (const [i, body] of parent.entries()) {
      // Each of the parent's requests goes on whole from the one before it: nothing of it is dropped.
      if (i > 0) assert.deepEqual(body.input.slice(0, parent[i - 1].input.length), parent[i - 1].input);
      assert.ok(!JSON.stringify(body.input).includes('half an answer'));
    }
    assert.ok(JSON.stringify(parent.at(-1).input).includes('child done'), 'the parent read the answer asked again');
    assert.equal(w.booked.length, child.length + parent.length);
  });

  test(`${model}: a sub-agent's broken answer is asked again as first sent`, OPTIONS, async (t) => {
    const { child } = await withSubagent(t, model);
    assert.deepEqual(child[1].input, child[0].input);
  });
}
