// A conversation whose session store the records no longer hold, on the real pinned agy (AGENTRUN_TEST_AGY names its
// binary; skipped without one), its model a scripted Gemini API on loopback: each later process starts a new session with
// the conversation so far, and its message is answered.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { beforeRequestOf } from '@parcha/agentrun-kernel/kernel/cap';
import { modelPortFor } from '@parcha/agentrun-kernel';
import { memorySessionStore } from '@parcha/agentrun-kernel/testing';
import { AGY_MODELS, agyAdapter } from '../dist/index.js';
import { stateDropped } from '../dist/state.js';
import { givenUp, openSession, scratch, streamRecords, until } from './helpers.mjs';

const AGY = process.env.AGENTRUN_TEST_AGY;
const skip = AGY ? false : 'AGENTRUN_TEST_AGY names no agy binary';
const MODEL = AGY_MODELS[0];
const costOf = (_model, u) => (u.input * 1.25 + u.output * 10 + (u.cacheRead ?? 0) * 0.125) / 1e6;
const PRICE = { id: MODEL, api: 'gemini-generate', price: { input: 1.25, output: 10, cacheRead: 0.125, cacheWrite: 0 }, outputCeiling: 32_000 };

/** The scripted model: `reads.left` more parts to read, then an answer. A request that repeats the start of the one
 *  before it counts that much as cached. `hold`: the next request waits for it. */
async function gemini(t) {
  const api = { requests: [], reads: { left: 0 }, hold: undefined };
  let before = '';
  const server = createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    if (req.method !== 'POST') return void res.writeHead(404).end();
    // What agy sent: `input` is the proxy's own copy of it, for a gateway's count.
    const { input: _, ...body } = JSON.parse(raw);
    const text = JSON.stringify(body.contents);
    let same = 0;
    while (same < text.length && text[same] === before[same]) same += 1;
    before = text;
    const prompt = Math.ceil(JSON.stringify(body).length / 4);
    const cached = same > 4_000 ? Math.floor(same / 4) : 0;
    api.requests.push({ prompt, cached, text });
    await api.hold;
    if (res.destroyed) return;
    const part = body.tools?.flatMap((x) => x.functionDeclarations ?? []).find((d) => /part$/.test(d.name))?.name;
    const parts = api.reads.left-- > 0 ? [{ functionCall: { name: part, args: { name: `p${api.requests.length}`, toolSummary: 'Read a part' } } }] : [{ text: 'READ_IT.' }];
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.end(`data: ${JSON.stringify({ candidates: [{ content: { role: 'model', parts }, finishReason: 'STOP' }], usageMetadata: { promptTokenCount: prompt, cachedContentTokenCount: cached, candidatesTokenCount: 30, totalTokenCount: prompt + 30 } })}\r\n\r\n`);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => (server.closeAllConnections(), server.close()));
  return Object.assign(api, { url: `http://127.0.0.1:${server.address().port}` });
}

/** One process of the real agy on `store`, under a cap of `capUsd`. */
async function talk(t, api, store, capUsd = 1_000) {
  const adapter = agyAdapter({ binary: AGY, model: MODEL, provider: { origin: api.url, credential: () => 'not-a-secret' }, price: costOf, sessionsDir: join(scratch(), 'sessions'), env: { PATH: process.env.PATH, HOME: scratch() } });
  let words = 0;
  const part = { name: 'part', description: 'Reads one part of the log.', inputSchema: { type: 'object', properties: { name: { type: 'string' } }, required: ['name'] }, replay: 'never', call: async () => ({ text: Array.from({ length: 900 }, () => `word${(words += 7919) % 100_000}`).join(' ') }) };
  const writer = await store.open('s1');
  const booked = [];
  const booking = await modelPortFor(writer, { key: 's1', onEvent: (event) => { if (event.type === 'request_end') booked.push(event.usage); }, beforeRequest: beforeRequestOf({ capUsd: () => capUsd, modelOf: () => PRICE }) });
  const opened = await openSession(t, undefined, { adapter, store, tools: [part], gate: async () => 'allow', spec: { contextWindow: 128_000 }, models: booking.models, writer });
  const say = async (text) => (await opened.session.send(text), opened.session.turnEnd());
  const shown = () => opened.events.filter(({ type }) => type === 'text').map(({ delta }) => delta).join('');
  return { ...opened, booked, say, shown };
}

/** A conversation past what the records hold: FIRST_TASK, `reads` parts, READ_IT. */
async function dropped(t, api, reads) {
  const store = memorySessionStore();
  const { say, session } = await talk(t, api, store);
  api.reads.left = reads;
  assert.equal((await say('FIRST_TASK: read the log part by part.')).status, 'completed');
  await session.close();
  const passed = await givenUp(store);
  assert.equal(stateDropped(await streamRecords(passed, 'acp.state')), true);
  return passed;
}
/** Its sessions, each once: one has a record when it opens and one when it has heard the conversation. */
const sessions = async (store) => [...new Set((await streamRecords(store, 'acp.session')).map(({ sessionId }) => sessionId))];

test('a conversation its records no longer hold: the next message is answered in one new session, told the conversation so far, and the ones after it load that session, each request booked once', { skip, timeout: 120_000 }, async (t) => {
  const api = await gemini(t);
  // Its parts are far past what a new session is told of them.
  const store = await dropped(t, api, 70);
  let last;
  for (const [n, message] of ['SECOND_MESSAGE', 'THIRD_MESSAGE', 'FOURTH_MESSAGE'].entries()) {
    api.reads.left = 1;
    const before = api.requests.length;
    const had = (await sessions(store)).length;
    const next = await talk(t, api, store);
    const end = await next.say(message);
    assert.equal(end.status, 'completed', end.error);
    const after = api.requests.slice(before);
    assert.equal((await sessions(store)).length, had + (n === 0 ? 1 : 0), n === 0 ? 'one new session' : 'the session kept again');
    assert.equal(stateDropped(await streamRecords(store, 'acp.state')), false, 'the mark is lifted');
    assert.equal(after.length, 2);
    assert.deepEqual(next.booked.map((u) => [u.input + u.cacheRead, u.cacheRead]), after.map(({ prompt, cached }) => [prompt, cached]));
    for (const each of ['FIRST_TASK', 'READ_IT', ...(n > 0 ? ['SECOND_MESSAGE'] : [])]) assert.ok(after[0].text.includes(each), `${message} knows ${each}`);
    assert.equal(after[0].text.split(message).length - 1, 1, 'the message once');
    // Loaded, it holds what the message before it ended with and the new message, nothing twice.
    if (last !== undefined) assert.ok(after[0].prompt - last < 500, `${after[0].prompt} tokens after ${last}`);
    if (last !== undefined) assert.ok(after[0].cached > after[0].prompt * 0.8, 'mostly from the cache');
    last = after.at(-1).prompt;
    t.diagnostic(`${message}: ${after.map(({ prompt, cached }) => `${prompt} tokens, ${cached} cached`).join('; ')}; $${next.booked.reduce((sum, u) => sum + costOf(MODEL, u), 0).toFixed(6)}`);
    // An ordinary follow-up, in the same process.
    if (n === 2) {
      const at = api.requests.length;
      assert.equal((await next.say('FIFTH_MESSAGE')).status, 'completed');
      t.diagnostic(`a follow-up beside it: ${api.requests.slice(at).map(({ prompt, cached }) => `${prompt} tokens, ${cached} cached`).join('; ')}; $${costOf(MODEL, next.booked.at(-1)).toFixed(6)}`);
    }
    await next.session.close();
  }
});

test('a new start with no room for its first request under the cap: refused in words, nothing sent, nothing booked', { skip, timeout: 120_000 }, async (t) => {
  const api = await gemini(t);
  const store = await dropped(t, api, 70);
  const before = api.requests.length;
  const { say, booked, shown } = await talk(t, api, store, 0.001);
  const end = await say('SECOND_MESSAGE');
  assert.match(`${end.error ?? ''}${shown()}`, /spend_cap_reached/);
  assert.deepEqual([api.requests.length - before, booked.length], [0, 0]);
});

test('a process lost in that new start: the next one answers the message, and what was asked before it is not asked again', { skip, timeout: 120_000 }, async (t) => {
  const api = await gemini(t);
  const store = await dropped(t, api, 70);
  const lost = await talk(t, api, store);
  api.reads.left = 1;
  const before = api.requests.length;
  await lost.session.send('SECOND_MESSAGE');
  // The step's answer is whole and its part read; the request after it waits.
  await until(() => api.requests.length > before, 'the first request', 30_000);
  let go;
  api.hold = new Promise((resolve) => (go = resolve));
  await until(() => api.requests.length > before + 1, 'the request after it', 30_000);
  lost.stop(new Error('the runner is gone'));
  await lost.session.close().catch(() => {});
  api.hold = undefined;
  go();
  const at = api.requests.length;
  const next = await talk(t, api, store);
  assert.equal(next.session.state, 'open_turn');
  await next.session.recover();
  const end = await next.session.turnEnd();
  assert.equal(end.status, 'completed', end.error);
  const after = api.requests.slice(at);
  t.diagnostic(`${after.length} request(s) after it, ${next.booked.length} booked, ${lost.booked.length} before`);
  assert.equal(after.length, 1);
  assert.equal(next.booked.length, 1);
  assert.ok(after[0].text.includes('FIRST_TASK') && after[0].text.includes('SECOND_MESSAGE'));
});
