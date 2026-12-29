// A model whose answer breaks off, or ends with nothing to go on with, under the real pinned agy (AGENTRUN_TEST_AGY names its binary; skipped without one),
// against a scripted Gemini API on loopback: what agy asks again, what is booked, what the person sees, and what the
// session, its next request and a new session keep of it. No real model.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { modelPortFor } from '@parcha/agentrun-kernel';
import { beforeRequestOf } from '@parcha/agentrun-kernel/kernel/cap';
import { memorySessionStore } from '@parcha/agentrun-kernel/testing';
import { AGY_MODELS, agyAdapter, STEP_AGAIN, STEP_BROKE_OFF, STEP_BROKE_ONCE, STEP_FAILED, STEP_FAILED_CODE, STEP_LIMIT, STEP_LIMIT_CODE, STEP_TRIES_MOST } from '../dist/index.js';
import { contextNote, NOTE_UNFINISHED } from '../dist/harness.js';
import { givenUp, openSession, scratch, stateOf, transcript, until } from './helpers.mjs';

const AGY = process.env.AGENTRUN_TEST_AGY;
const skip = AGY ? false : 'AGENTRUN_TEST_AGY names no agy binary';
const row = (title, fn) => test(title, { skip, timeout: 170_000 }, fn);
const MODEL = AGY_MODELS[0];
const PRICE = { id: MODEL, api: 'gemini-generate', price: { input: 1.25, output: 10, cacheRead: 0.125, cacheWrite: 0 }, outputCeiling: 32_000 };
const costOf = (_model, u) => (u.input * 1.25 + u.output * 10 + (u.cacheRead ?? 0) * 0.125) / 1e6;
const ENDED = `${STEP_FAILED_CODE}: ${STEP_FAILED}`;
const later = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** The scripted model: the nth request of the turn gets `plan(n, text)`: `half` (words, then the connection goes),
 *  `call` (a whole call of our tool, then it goes), `silent` (words, then nothing), a status, `{ text }`, or `{ parts,
 *  finish, read }`: an answer that ends whole, `parts` told our tool's name, sent after a moment; `read`: its input. */
async function gemini(t, plan) {
  const asked = [];
  const server = createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    if (req.method !== 'POST') return void res.writeHead(404).end();
    const body = JSON.parse(raw);
    asked.push(JSON.stringify(body.contents));
    const said = plan(asked.length, asked.at(-1));
    if (typeof said === 'number') return void res.writeHead(said, { 'content-type': 'application/json' }).end(JSON.stringify({ error: { code: said, message: 'down', status: 'UNAVAILABLE' } }));
    if (said.raw !== undefined) return void res.writeHead(200, { 'content-type': 'text/event-stream' }).end(said.raw);
    const tool = (body.tools ?? []).flatMap((x) => x.functionDeclarations ?? []).find((d) => /echo$/.test(d.name))?.name;
    const parts = said.finish ? said.parts?.(tool) : said === 'call' ? [{ functionCall: { name: tool, args: { text: 'x', toolSummary: 'Echo' } } }] : [{ text: said.text ?? 'HALF' }];
    const event = `data: ${JSON.stringify({ candidates: [{ ...(parts ? { content: { role: 'model', parts } } : {}), ...(said.text || said.finish ? { finishReason: said.finish ?? 'STOP' } : {}) }], usageMetadata: { promptTokenCount: said.read ?? 5_000, candidatesTokenCount: 5, totalTokenCount: (said.read ?? 5_000) + 5 } })}\r\n\r\n`;
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    if (said.finish) await later(300);
    if (said.text || said.finish) return void res.end(event);
    res.write(event, () => said === 'silent' || setTimeout(() => res.destroy(), 100));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => (server.closeAllConnections(), server.close()));
  return { url: `http://127.0.0.1:${server.address().port}`, asked };
}

/** One process of the real agy on `store`, under a cap of `capUsd`; `held`: its requests sent and not yet booked. */
async function talk(t, api, { store = memorySessionStore(), capUsd = 1_000 } = {}) {
  const adapter = agyAdapter({ binary: AGY, model: MODEL, provider: { origin: api.url, credential: () => 'not-a-secret' }, price: costOf, sessionsDir: join(scratch(), 'sessions'), env: { PATH: process.env.PATH, HOME: scratch() } });
  const seen = { ran: 0, booked: [], open: 0 };
  const echo = { name: 'echo', description: 'Echo the text back.', inputSchema: { type: 'object', properties: { text: { type: 'string' } } }, replay: 'never', call: async () => (seen.ran++, { text: 'ECHOED' }) };
  const writer = await store.open('s1');
  const { models } = await modelPortFor(writer, { key: 's1', onEvent: (event) => void (event.type === 'request_end' && seen.booked.push(event.usage)), beforeRequest: beforeRequestOf({ capUsd: () => capUsd, modelOf: () => PRICE }) });
  const counted = { ...models, beforeRequest: async (...args) => { const answer = await models.beforeRequest(...args); if (!answer?.refuse) seen.open++; return answer; }, afterRequest: async (...args) => (seen.open--, models.afterRequest(...args)) };
  const opened = await openSession(t, undefined, { adapter, store, tools: [echo], gate: async () => 'allow', spec: { contextWindow: 128_000 }, models: counted, writer });
  const say = async (text) => (await opened.session.send(text), opened.session.turnEnd());
  /** What the timeline showed: its text as written, a notice between two. */
  const shown = () => opened.events.reduce((all, event) => {
    if (event.type === 'text') all[all.length - 1] += event.delta;
    else if (event.type === 'notice') all.push(event.text, '');
    return all;
  }, ['']).map((each) => each.trim()).filter(Boolean);
  const answers = async () => (await transcript(store)).filter((entry) => entry.role === 'assistant').map((entry) => entry.text.trim());
  return Object.assign(opened, { store, seen, say, shown, answers });
}
/** What the session's journal books each request of its at: its figure, and the rule that gave it. */
const bookedIn = async (store) => (await store.read('s1')).filter((record) => record.kind === 'runner.turn').map(({ data }) => data);
const times = (text, word) => text.split(word).length - 1;

for (const mended of [true, false])
  row(`an answer that breaks off ${mended ? 'once and then comes whole is the whole answer alone' : `each time is asked ${STEP_TRIES_MOST} times, and the run ends saying so`}`, async (t) => {
    const api = await gemini(t, (n, text) => (text.includes('NEXT') ? { text: 'BACK' } : mended && n > 1 ? { text: 'ALL_OF_IT' } : 'half'));
    const { session, store, seen, say, shown, answers } = await talk(t, api);
    const end = await say('FIRST');
    const tries = mended ? 2 : STEP_TRIES_MOST;
    await later(3_000);
    t.diagnostic(`${api.asked.length} asked, booked ${JSON.stringify(seen.booked)}, ${end.status} ${end.error ?? ''}, shown ${JSON.stringify(shown())}`);
    assert.deepEqual([api.asked.length, seen.booked.length, seen.open], [tries, tries, 0], 'each try asked and booked once, nothing sent after them, nothing held');
    assert.deepEqual([end.status, end.error], mended ? ['completed', undefined] : ['failed', ENDED]);
    assert.deepEqual(shown(), mended ? ['HALF', STEP_AGAIN, 'ALL_OF_IT'] : ['HALF', ...Array(tries - 1).fill([STEP_AGAIN, 'HALF']).flat()]);
    assert.deepEqual(await answers(), mended ? ['ALL_OF_IT'] : [], 'no part of a broken answer is kept as one');
    // Told to a new session, the agent's own kept no more.
    await session.close();
    const next = await talk(t, api, { store: await givenUp(store) });
    assert.equal((await next.say('NEXT')).status, 'completed', 'the next message is answered');
    const told = api.asked.at(-1);
    assert.deepEqual([times(told, 'FIRST'), times(told, 'HALF'), times(told, 'ALL_OF_IT'), times(told, NOTE_UNFINISHED)], mended ? [1, 0, 1, 0] : [1, 0, 0, 0], told.slice(-2_000));
  });

for (const mended of [true, false])
  row(`an answer that breaks off after a whole tool call runs none of it${mended ? ', and the whole one after it is the answer' : ', however often it comes'}`, async (t) => {
    const api = await gemini(t, (n) => (mended && n > 1 ? { text: 'ALL_OF_IT' } : 'call'));
    const { store, seen, say, answers } = await talk(t, api);
    const end = await say('FIRST');
    t.diagnostic(`${api.asked.length} asked, ${seen.booked.length} booked, ${seen.ran} ran, ${end.status} ${end.error ?? ''}`);
    assert.deepEqual([seen.ran, seen.open, seen.booked.length], [0, 0, api.asked.length]);
    assert.deepEqual([api.asked.length, end.status, end.error], mended ? [2, 'completed', undefined] : [STEP_TRIES_MOST, 'failed', ENDED]);
    assert.deepEqual(await answers(), mended ? ['ALL_OF_IT'] : []);
    assert.ok(!(contextNote(await stateOf(store)) ?? '').includes('Echo'), 'nor does a new session hear of the call');
  });

for (const [what, raw] of [['before any words', ''], ['after words', `data: ${JSON.stringify({ candidates: [{ content: { role: 'model', parts: [{ text: 'HALF' }] } }] })}\r\n\r\n`]])
  row(`an event agy cannot read, ${what}: its error is never the run's answer`, async (t) => {
    const api = await gemini(t, () => ({ raw: `${raw}data: {"candidates": [\r\n\r\n` }));
    const { seen, say, answers } = await talk(t, api);
    const end = await say('FIRST');
    t.diagnostic(`${api.asked.length} asked, ${seen.booked.length} booked, ${end.status} ${end.error ?? ''}`);
    assert.ok(api.asked.length <= STEP_TRIES_MOST);
    assert.deepEqual([end.status, seen.booked.length, seen.open], ['failed', api.asked.length, 0]);
    assert.equal(end.error, `${STEP_FAILED_CODE}: ${api.asked.length === 1 ? STEP_BROKE_ONCE : STEP_FAILED}`);
    assert.deepEqual(await answers(), []);
  });

row('refusals between broken answers are no paid tries', async (t) => {
  const api = await gemini(t, (n) => (n === 1 || n === 4 ? 'half' : n < 6 ? 503 : { text: 'ALL_OF_IT' }));
  const { seen, say, answers } = await talk(t, api);
  const end = await say('FIRST');
  assert.deepEqual([api.asked.length, seen.booked.length, seen.open, end.status], [6, 6, 0, 'completed'], end.error);
  assert.equal(seen.booked.filter((usage) => usage.usd === 0).length, 3, 'three cost nothing');
  assert.deepEqual(await answers(), ['ALL_OF_IT']);
});

for (const during of [true, false])
  row(`a stop ${during ? 'while the second try answers' : 'between two tries'} is followed by no request, and the next message is answered`, async (t) => {
    const api = await gemini(t, (n, text) => (text.includes('NEXT') ? { text: 'BACK' } : n === 1 ? 'half' : 'silent'));
    const { session, seen, say } = await talk(t, api);
    await session.send('FIRST');
    await until(() => (during ? api.asked.length === 2 && seen.open === 1 : seen.booked.length === 1), 'the try');
    if (during) await later(300);
    await session.interrupt();
    const tries = during ? 2 : 1;
    await later(8_000);
    assert.deepEqual([api.asked.length, seen.booked.length, seen.open], [tries, tries, 0], 'each booked once');
    const end = await say('NEXT');
    assert.equal(end.status, 'completed', end.error);
    assert.equal(api.asked.length, tries + 1);
  });

row('a message that waits while a step keeps breaking off is answered once the turn failed', async (t) => {
  const api = await gemini(t, (_, text) => (text.includes('NEXT') ? { text: 'BACK' } : 'half'));
  const { session, seen, answers } = await talk(t, api);
  await session.send('FIRST');
  await until(() => api.asked.length === 2, 'the second try');
  await session.send('NEXT');
  await until(async () => (await answers()).includes('BACK'), 'the answer', 120_000);
  assert.deepEqual([api.asked.length, seen.booked.length], [STEP_TRIES_MOST + 1, STEP_TRIES_MOST + 1]);
});

row("the cap reached while a step keeps breaking off ends the turn in the cap's words, never above it", async (t) => {
  const api = await gemini(t, () => 'half');
  // Room for what two tries are booked at, and not for a third.
  const capUsd = 1.2;
  const { store, seen, say, shown } = await talk(t, api, { capUsd });
  const end = await say('FIRST');
  const booked = await bookedIn(store);
  const paid = booked.reduce((sum, entry) => sum + (entry.bookedUsd ?? entry.usd), 0);
  t.diagnostic(`${api.asked.length} asked of a cap of ${capUsd}, booked ${JSON.stringify(booked)}, ${end.status} ${end.error ?? ''}; ${JSON.stringify(shown().at(-1))}`);
  assert.match(`${end.error ?? ''}${shown().join(' ')}`, /spend_cap_reached/);
  assert.doesNotMatch(end.error ?? '', new RegExp(STEP_FAILED_CODE));
  assert.deepEqual([api.asked.length, booked.length, seen.open], [2, 2, 0]);
  assert.ok(paid <= capUsd);
});

row('a process lost between two tries: the next one goes on with the count', async (t) => {
  const api = await gemini(t, () => 'half');
  const lost = await talk(t, api);
  await lost.session.send('FIRST');
  await until(() => lost.seen.booked.length === 3, 'three tries', 60_000);
  lost.stop(new Error('the runner is gone'));
  await lost.session.close().catch(() => {});
  assert.equal(api.asked.length, 3);
  const next = await talk(t, api, { store: lost.store });
  await next.session.recover();
  const end = await next.session.turnEnd();
  t.diagnostic(`${api.asked.length} asked, ${lost.seen.booked.length} + ${next.seen.booked.length} booked, ${end.status} ${end.error ?? ''}`);
  assert.deepEqual([end.status, end.error], ['failed', ENDED]);
  assert.equal(api.asked.length, STEP_TRIES_MOST);
});

// An answer that ends whole and holds nothing agy goes on with: it asks on, its input a little longer each time.
const CALL = (name) => ({ functionCall: { name, args: { text: 'x', toolSummary: 'Echo' } } });
const LIMITED = `${STEP_LIMIT_CODE}: ${STEP_LIMIT}`;
const NOTHING = { finish: 'STOP' };
const RUNS = { finish: 'STOP', parts: (tool) => [CALL(tool)] };
const UNKNOWN = { finish: 'STOP', parts: () => [{ text: 'let me look' }, CALL('no_such_tool')] };
const CUT_CALL = { finish: 'MAX_TOKENS', parts: (tool) => [CALL(tool)] };
const ENDINGS = {
  'no content': NOTHING,
  'no parts': { finish: 'STOP', parts: () => [] },
  'an empty text': { finish: 'STOP', parts: () => [{ text: '' }] },
  'thoughts alone': { finish: 'STOP', parts: () => [{ text: 'thinking', thought: true }] },
  'words and a call of a tool it was not given': UNKNOWN,
  'nothing at its output limit': { finish: 'MAX_TOKENS' },
  'a call at its output limit': CUT_CALL,
  'words and a call at its output limit': { finish: 'MAX_TOKENS', parts: (tool) => [{ text: 'let me look' }, CALL(tool)] },
  'a call that could not be formed': { finish: 'MALFORMED_FUNCTION_CALL' },
  'a call that was not expected': { finish: 'UNEXPECTED_TOOL_CALL' },
  'another reason': { finish: 'OTHER' },
};
for (const [ending, answer] of Object.entries(ENDINGS))
  row(`an answer that ends with ${ending} each time is asked ${STEP_TRIES_MOST} times, and the run ends saying so`, async (t) => {
    const api = await gemini(t, () => answer);
    const { seen, say, answers } = await talk(t, api);
    const end = await say('FIRST');
    await later(2_000);
    t.diagnostic(`${ending}: ${api.asked.length} asked, ${seen.booked.length} booked, ${seen.ran} ran, ${end.status} ${end.error ?? ''}`);
    assert.deepEqual([api.asked.length, seen.booked.length, seen.open, seen.ran], [STEP_TRIES_MOST, STEP_TRIES_MOST, 0, 0]);
    // agy itself asks a call cut at the limit five times, and calls its turn complete.
    assert.deepEqual([end.status, end.error], ['failed', answer.finish === 'MAX_TOKENS' ? LIMITED : ENDED]);
    assert.deepEqual(await answers(), []);
  });

for (const [title, plan, ran, status] of [
  ['one that ends with nothing after a tool ran, and then words', [RUNS, NOTHING], 1],
  ['three with nothing, a call that runs, and three with nothing', [NOTHING, NOTHING, NOTHING, RUNS, NOTHING, NOTHING, NOTHING], 1],
  ['two calls of a tool it was not given, a call that runs, and four with nothing', [UNKNOWN, UNKNOWN, RUNS, NOTHING, NOTHING, NOTHING, NOTHING], 1],
  ['one that breaks off, one with nothing, two calls it cannot run and one cut at the limit', ['half', NOTHING, UNKNOWN, UNKNOWN, CUT_CALL], 0, 'failed'],
])
  row(`${title}: ${status ? 'one count for all, and the run ends' : 'the turn goes on to its answer'}`, async (t) => {
    const api = await gemini(t, (n) => plan[n - 1] ?? { text: 'ALL_OF_IT' });
    const { seen, say, answers } = await talk(t, api);
    const end = await say('FIRST');
    t.diagnostic(`${api.asked.length} asked, ${seen.booked.length} booked, ${seen.ran} ran, ${end.status} ${end.error ?? ''}`);
    const asked = plan.length + (status ? 0 : 1);
    assert.deepEqual([api.asked.length, seen.booked.length, seen.open, seen.ran, end.status, end.error], [asked, asked, 0, ran, status ?? 'completed', status && LIMITED]);
    assert.deepEqual(await answers(), status ? [] : ['ALL_OF_IT']);
  });

row('a stop while an answer after one with nothing arrives is followed by no request, and the next message is answered', async (t) => {
  const api = await gemini(t, (n, text) => (text.includes('NEXT') ? { text: 'BACK' } : n === 1 ? NOTHING : 'silent'));
  const { session, seen, say } = await talk(t, api);
  await session.send('FIRST');
  await until(() => api.asked.length === 2 && seen.open === 1, 'the second try');
  await later(300);
  await session.interrupt();
  await later(8_000);
  assert.deepEqual([api.asked.length, seen.booked.length, seen.open], [2, 2, 0]);
  assert.equal((await say('NEXT')).status, 'completed');
  assert.equal(api.asked.length, 3);
});

row('a message that waits while answers end with nothing is answered once the turn failed', async (t) => {
  const api = await gemini(t, (_, text) => (text.includes('NEXT') ? { text: 'BACK' } : NOTHING));
  const { session, seen, answers } = await talk(t, api);
  await session.send('FIRST');
  await until(() => api.asked.length === 2, 'the second try');
  await session.send('NEXT');
  await until(async () => (await answers()).includes('BACK'), 'the answer', 60_000);
  assert.deepEqual([api.asked.length, seen.booked.length], [STEP_TRIES_MOST + 1, STEP_TRIES_MOST + 1]);
});

row("the cap reached while answers end with nothing ends the turn in the cap's words", async (t) => {
  const api = await gemini(t, () => ({ ...NOTHING, read: 60_000 }));
  const capUsd = 0.45;
  const { store, seen, say, shown } = await talk(t, api, { capUsd });
  const end = await say('FIRST');
  const booked = await bookedIn(store);
  t.diagnostic(`${api.asked.length} asked of a cap of ${capUsd}, booked ${JSON.stringify(booked.map(({ usd, bookedUsd }) => bookedUsd ?? usd))}, ${end.status} ${end.error ?? ''}`);
  assert.match(`${end.error ?? ''}${shown().join(' ')}`, /spend_cap_reached/);
  assert.doesNotMatch(end.error ?? '', new RegExp(STEP_FAILED_CODE));
  assert.ok(api.asked.length < STEP_TRIES_MOST && booked.length === api.asked.length && seen.open === 0);
  assert.ok(booked.reduce((sum, entry) => sum + (entry.bookedUsd ?? entry.usd), 0) <= capUsd);
});

/** `inner` as a process leaves it that ended before it kept the count of its `tries`th try. */
const uncounted = (inner, tries) => {
  const read = async (...asked) => (await inner.read(...asked)).map((record) => {
    if (!record.data?.input?.streams?.['acp.tries']?.entries.some(({ data }) => data?.tries === tries)) return record;
    const without = structuredClone(record);
    delete without.data.input.streams['acp.tries'];
    return without;
  });
  return { ...inner, read, open: async (...asked) => ({ ...(await inner.open(...asked)), read: () => read(asked[0]) }) };
};
for (const [losses, counted, title] of [[1, true, 'the next one goes on with the count'], [1, false, 'its try sent and not yet counted, one more is asked'], [2, false, 'twice, its try sent and not yet counted, one more is asked for each']])
  row(`a process lost while answers end with nothing: ${title}`, async (t) => {
    const api = await gemini(t, (n) => (n > 3 && n <= 3 + losses ? 'silent' : NOTHING));
    let store = memorySessionStore();
    for (let loss = 0; loss < losses; loss++) {
      const lost = await talk(t, api, { store });
      await (loss ? lost.session.recover() : lost.session.send('FIRST'));
      await until(() => api.asked.length === 4 + loss, 'the fourth try', 60_000);
      await later(1_000);
      lost.stop(new Error('the runner is gone'));
      await lost.session.close().catch(() => {});
      if (!counted) store = uncounted(store, 4);
    }
    const next = await talk(t, api, { store });
    await next.session.recover();
    const end = await next.session.turnEnd();
    const booked = await bookedIn(store);
    t.diagnostic(`${api.asked.length} asked, ${booked.length} booked, ${end.status} ${end.error ?? ''}`);
    assert.deepEqual([end.status, end.error], ['failed', ENDED]);
    assert.deepEqual([api.asked.length, booked.length], Array(2).fill(STEP_TRIES_MOST + (counted ? 0 : losses)));
  });

// A conversation that fills its model's context: after an answer that read so much, agy asks for a summary before it goes on.
const FULL = { finish: 'STOP', parts: (tool) => [CALL(tool)], read: 90_000 };
const SUMMARY = 'Write a continuation summary';
const EMPTY = { finish: 'STOP' };
const THOUGHT = { finish: 'STOP', parts: () => [{ text: 'thinking', thought: true }] };
for (const [what, plan, end, summaries] of [
  ['breaks off once and then comes whole', (n) => (n === 1 ? 'half' : { text: 'THE_SUMMARY' }), ['completed', undefined], 2],
  ['breaks off each time until the turn is over', (n) => (n <= STEP_TRIES_MOST ? 'half' : { text: 'THE_SUMMARY' }), ['failed', `${STEP_FAILED_CODE}: ${STEP_BROKE_OFF}`], STEP_TRIES_MOST],
  ['ends without a word once and then comes whole', (n) => (n === 1 ? EMPTY : { text: 'THE_SUMMARY' }), ['completed', undefined], 2],
  // agy goes on without one after so many, and answers.
  ['ends without a word five times', (n) => (n <= STEP_TRIES_MOST ? EMPTY : { text: 'THE_SUMMARY' }), ['completed', undefined], STEP_TRIES_MOST],
  ['ends with thoughts alone five times', (n) => (n <= STEP_TRIES_MOST ? THOUGHT : { text: 'THE_SUMMARY' }), ['completed', undefined], STEP_TRIES_MOST],
  ['ends without a word four times and then breaks off', (n) => (n < STEP_TRIES_MOST ? EMPTY : n === STEP_TRIES_MOST ? 'half' : { text: 'THE_SUMMARY' }), ['failed', ENDED], STEP_TRIES_MOST],
])
  row(`a summary that ${what}: the turn ends ${end[0]}, each try booked once, and the next message is answered`, async (t) => {
    let asks = 0;
    const api = await gemini(t, (_, text) => (text.includes(SUMMARY) ? plan(++asks) : text.includes('NEXT') ? { text: 'BACK' } : text.includes('ECHOED') || asks > 0 ? { text: 'ALL_OF_IT' } : FULL));
    const { seen, say, shown, answers } = await talk(t, api);
    const first = await say('FIRST');
    await later(3_000);
    t.diagnostic(`${api.asked.length} asked, ${asks} summaries, ${seen.booked.length} booked, ${first.status} ${first.error ?? ''}, shown ${JSON.stringify(shown())}, kept ${JSON.stringify(await answers())}`);
    assert.equal(asks, summaries);
    assert.deepEqual([first.status, first.error], end);
    assert.deepEqual([seen.booked.length, seen.open], [api.asked.length, 0]);
    assert.deepEqual(await answers(), end[0] === 'completed' ? ['ALL_OF_IT'] : [], "agy's own words are no answer");
    const next = await say('NEXT');
    t.diagnostic(`next: ${next.status} ${next.error ?? ''}, ${api.asked.length} asked, ${asks} summaries`);
    assert.equal(next.status, 'completed', next.error);
    assert.equal(asks, end[0] === 'completed' ? summaries : summaries + 1, 'a summary still owed is asked again');
    assert.deepEqual([seen.booked.length, seen.open], [api.asked.length, 0]);
  });
