// A long conversation on the real pinned agy (AGENTRUN_TEST_AGY names its binary; skipped without one): its model is a
// scripted Gemini API on loopback, which reports each prompt at a fixed rate a byte. agy sums the
// conversation up in time for the window the session's results are held to, and goes on from its summary.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { beforeRequestOf } from '@parcha/agentrun-kernel/kernel/cap';
import { modelPortFor } from '@parcha/agentrun-kernel';
import { memorySessionStore } from '@parcha/agentrun-kernel/testing';
import { AGY_MODELS, AGY_SUMMARY_SHARE, agyAdapter } from '../dist/index.js';
import { openSession, scratch, until } from './helpers.mjs';

const AGY = process.env.AGENTRUN_TEST_AGY;
const skip = AGY ? false : 'AGENTRUN_TEST_AGY names no agy binary';
const WINDOW = 128_000;
const MODEL = AGY_MODELS[0];
const FACT = 'The code word is RED-SEVEN.';
/** A part's characters: fewer than agy itself cuts a result at. */
const PART = 9_000;
const END = 'END_OF_PART';
const PRICE = { id: MODEL, api: 'gemini-generate', price: { input: 1.25, output: 10, cacheRead: 0.125, cacheWrite: 0 }, outputCeiling: 32_000 };
const costOf = (_model, u) => (u.input * 1.25 + u.output * 10 + (u.cacheRead ?? 0) * 0.125) / 1e6;

/** The scripted Gemini API: `step({ n, body })` says what a step does, `{ call }` (a part's name to read) or `{ text }`;
 *  a request for a summary is answered by `summary` (default: a short one that keeps the fact). Each request kept. */
async function gemini(t, { rate = 0.8, step, summary = async () => ({ text: `THE_SUMMARY: ${FACT} Parts were read.` }) }) {
  const requests = [];
  const server = createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    if (req.method !== 'POST') return void res.writeHead(404).end();
    const body = JSON.parse(raw);
    const last = body.contents.at(-1);
    const asks = /Write a continuation summary/.test(JSON.stringify(last));
    // What agy sent: `input` is the proxy's own copy of it, for a gateway's count.
    const { input: _, ...sent } = body;
    const prompt = Math.ceil(JSON.stringify(sent).length / rate);
    const results = body.contents.flatMap((c) => c.parts ?? []).filter((p) => p.functionResponse).map((p) => JSON.stringify(p.functionResponse.response));
    const request = { kind: asks ? 'summary' : 'step', prompt, results: results.length, last: results.at(-1) ?? '', body, raw };
    requests.push(request);
    const said = asks ? await summary({ n: requests.length, res }) : step({ n: requests.length, request });
    if (!said || res.destroyed) return;
    const echo = body.tools?.flatMap((x) => x.functionDeclarations ?? []).find((d) => /part$/.test(d.name))?.name;
    const parts = said.call ? [{ functionCall: { name: echo, args: { name: said.call, toolSummary: 'Read a part' } } }] : [{ text: said.text }];
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.end(`data: ${JSON.stringify({ candidates: [{ content: { role: 'model', parts }, finishReason: 'STOP' }], usageMetadata: { promptTokenCount: prompt, cachedContentTokenCount: Math.floor(prompt * 0.9), candidatesTokenCount: 30, totalTokenCount: prompt + 30 } })}\r\n\r\n`);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => (server.closeAllConnections(), server.close()));
  return { url: `http://127.0.0.1:${server.address().port}`, requests };
}

const words = (seed, size) => {
  let text = '';
  for (let i = 0; text.length < size; i++) text += `word${(i * 7919 + seed * 31) % 100_000} `;
  return text.slice(0, size);
};

/** A session of the real agy on `api`, its part tool giving `size` characters. `window`: none is an engine that tells agy
 *  nothing. */
async function talk(t, api, { store = memorySessionStore(), window = WINDOW, size = PART, model = MODEL, cap = () => 1_000, onBooked } = {}) {
  const read = [];
  const adapter = agyAdapter({ binary: AGY, model, provider: { origin: api.url, credential: () => 'not-a-secret' }, price: costOf, sessionsDir: join(scratch(), 'sessions'), env: { PATH: process.env.PATH, HOME: scratch() } });
  const part = { name: 'part', description: 'Reads one part of the log.', inputSchema: { type: 'object', properties: { name: { type: 'string' } }, required: ['name'] }, replay: 'never', call: async ({ name }) => (read.push(name), { text: `${words(read.length, size - END.length)}${END}` }) };
  // The run's own booking, under a cap of `cap()` dollars.
  const writer = await store.open('s1');
  const booked = [];
  const booking = await modelPortFor(writer, { key: 's1', onEvent: (event) => { if (event.type === 'request_end') { booked.push(event); onBooked?.(event, booked); } }, beforeRequest: beforeRequestOf({ capUsd: cap, modelOf: () => PRICE }) });
  const opened = await openSession(t, undefined, { adapter, store, tools: [part], gate: async () => 'allow', spec: window ? { contextWindow: window } : {}, models: booking.models, writer });
  const say = async (text) => (await opened.session.send(text), opened.session.turnEnd());
  return { ...opened, store, read, booked, booking, say };
}

/** Steps that read parts until `most()` were read in this message, then answer. */
const reads = (most) => {
  let left = most;
  return Object.assign(() => (left-- > 0 ? { call: `p${left}` } : { text: 'READ_IT.' }), { again: (n) => (left = n) });
};
const kinds = (requests) => requests.map(({ kind }) => kind).join(' ');
const cutIn = (requests) => requests.filter(({ last }) => last && !last.includes(END));

test("a long conversation is summed up in time: every read comes whole before and after it, and agy goes on from the summary", { skip, timeout: 120_000 }, async (t) => {
  const step = reads(30);
  const api = await gemini(t, { step });
  const { say, read } = await talk(t, api);
  assert.equal((await say(`${FACT} Read the log part by part.`)).status, 'completed');
  step.again(5);
  assert.equal((await say('Read five more, then say the code word.')).status, 'completed');
  assert.equal(read.length, 35, 'each part read once');
  const at = api.requests.findIndex(({ kind }) => kind === 'summary');
  assert.ok(at > 0, 'agy asked for a summary');
  assert.match(api.requests[at].raw, /RED-SEVEN/, 'it is made from the whole conversation');
  assert.ok(api.requests[at].prompt > WINDOW * AGY_SUMMARY_SHARE && api.requests[at].prompt < WINDOW * 0.75, `at ${api.requests[at].prompt} tokens`);
  assert.deepEqual(cutIn(api.requests).map(({ prompt }) => prompt), [], 'no result cut or left out');
  for (const [n, { kind, raw }] of api.requests.entries()) if (n > at && kind === 'step') assert.match(raw, /THE_SUMMARY: The code word is RED-SEVEN/, `request ${n + 1} goes on from the summary`);
  assert.ok(api.requests[at + 1].prompt < WINDOW * 0.3, `goes on at ${api.requests[at + 1].prompt} tokens`);
  assert.ok(!/summary summary/.test(kinds(api.requests)), 'one request each');
});

for (const tokens of [125_000, 145_000]) test(`a conversation already ${tokens} tokens long, kept by an engine that told agy nothing: its next message is answered and it is summed up once`, { skip, timeout: 120_000 }, async (t) => {
  const store = memorySessionStore();
  const step = reads(Math.ceil((tokens - 22_600) / 12_000));
  const api = await gemini(t, { step });
  const old = await talk(t, api, { store, window: null });
  assert.equal((await old.say(`${FACT} Read the log part by part.`)).status, 'completed');
  assert.ok(api.requests.at(-1).prompt > tokens, `${api.requests.at(-1).prompt} tokens`);
  assert.ok(!kinds(api.requests).includes('summary'));
  await old.session.close();
  const before = api.requests.length;
  step.again(3);
  const next = await talk(t, api, { store });
  assert.equal((await next.say('Read three more, then say the code word.')).status, 'completed');
  step.again(1);
  assert.equal((await next.say('One more.')).status, 'completed');
  const after = api.requests.slice(before);
  t.diagnostic(after.map(({ kind, prompt, last }) => `${kind} ${prompt}${last && !last.includes(END) ? ' (a read left out)' : ''}`).join(', '));
  assert.equal(after.filter(({ kind }) => kind === 'summary').length, 1, kinds(after));
  assert.ok(after.findIndex(({ kind }) => kind === 'summary') <= 1, 'at once');
  assert.ok(after.length <= 8, kinds(after));
  assert.match(after.at(-1).raw, /THE_SUMMARY/);
});

test('a conversation that stays large after its summary: agy goes on, with no summary after every step', { skip, timeout: 120_000 }, async (t) => {
  const step = reads(12);
  // What is left is 100 000 tokens and more: past the part of the window agy is told at.
  const api = await gemini(t, { step, summary: async () => ({ text: `THE_SUMMARY: ${FACT} ${words(3, 60_000)}` }) });
  const { say, read } = await talk(t, api);
  const end = await say(`${FACT} Read the log part by part.`);
  t.diagnostic(`${end.status} ${api.requests.map(({ kind, prompt }) => `${kind} ${prompt}`).join(', ')}`);
  assert.equal(end.status, 'completed', end.error);
  assert.equal(read.length, 12);
  assert.equal(api.requests.filter(({ kind }) => kind === 'summary').length, 1);
});

test('what is booked is what the provider counted, with agy told and not told; its summary is one request, under the cap', { skip, timeout: 120_000 }, async (t) => {
  const runs = [];
  for (const window of [WINDOW, null]) {
    const api = await gemini(t, { step: reads(9) });
    const { say, booked, store } = await talk(t, api, { window });
    const end = await say(`${FACT} Read the log part by part.`);
    assert.equal(end.status, 'completed', end.error);
    assert.equal(booked.length, api.requests.length, 'each request booked once');
    for (const [n, { usage }] of booked.entries()) {
      const { prompt } = api.requests[n];
      assert.deepEqual([usage.input + usage.cacheRead, usage.cacheRead, usage.output], [prompt, Math.floor(prompt * 0.9), 30], `booking ${n + 1}`);
    }
    assert.doesNotMatch(JSON.stringify(await store.read('s1')), /524288|524318/, 'the told figure is nowhere in the journal');
    assert.doesNotMatch(JSON.stringify(end), /524288|524318/);
    runs.push({ summaries: api.requests.filter(({ kind }) => kind === 'summary').length, usd: booked.reduce((sum, { usage }) => sum + costOf(MODEL, usage), 0), requests: api.requests });
  }
  const [told, plain] = runs;
  assert.equal(told.summaries, 1);
  assert.equal(plain.summaries, 0);
  assert.deepEqual(told.requests.slice(0, 5).map(({ results }) => results), plain.requests.slice(0, 5).map(({ results }) => results));
  t.diagnostic(`told: ${told.requests.length} requests, $${told.usd.toFixed(6)}; not told: ${plain.requests.length}, $${plain.usd.toFixed(6)}`);
});

test("a cap with no room for the summary: it is not sent, and the turn ends in the cap's refusal", { skip, timeout: 120_000 }, async (t) => {
  const api = await gemini(t, { step: reads(9) });
  let limit = 1_000;
  const spent = (all) => all.reduce((sum, { usage }) => sum + costOf(MODEL, usage), 0);
  const { say, booked, events } = await talk(t, api, { cap: () => limit, onBooked: ({ usage }, all) => { if (usage.input + usage.cacheRead >= WINDOW * AGY_SUMMARY_SHARE) limit = spent(all) + 0.001; } });
  const end = await say(`${FACT} Read the log part by part.`);
  assert.equal(end.status, 'completed');
  assert.match(events.filter(({ type }) => type === 'text').map(({ delta }) => delta).join(''), /spend_cap_reached/, 'as any step the cap refuses');
  assert.equal(kinds(api.requests).includes('summary'), false);
  assert.equal(booked.length, api.requests.length);
});

test("another window's line follows it, and every model agy runs is told in time", { skip, timeout: 170_000 }, async (t) => {
  for (const [model, window] of [[MODEL, 200_000], ...AGY_MODELS.slice(1).map((each) => [each, WINDOW])]) {
    const api = await gemini(t, { step: reads(Math.ceil((window * 0.6) / 12_000)) });
    const { say, session } = await talk(t, api, { model, window });
    assert.equal((await say(`${FACT} Read the log part by part.`)).status, 'completed');
    const at = api.requests.findIndex(({ kind }) => kind === 'summary');
    assert.ok(at > 0 && api.requests[at].prompt > window * AGY_SUMMARY_SHARE && api.requests[at].prompt < window * 0.7, `${model} at ${api.requests[at]?.prompt} of ${window}`);
    assert.match(api.requests.at(-1).raw, /THE_SUMMARY/);
    await session.close();
  }
});

for (const how of ['a Stop', 'a lost process']) test(`${how} while the summary is made: the next message is answered with the conversation, nothing read twice`, { skip, timeout: 120_000 }, async (t) => {
  const store = memorySessionStore();
  const step = reads(16);
  let holding;
  let hold = true;
  const api = await gemini(t, { step, summary: ({ res }) => (hold ? new Promise((resolve) => ((holding = true), res.on('close', () => resolve(undefined)))) : Promise.resolve({ text: `THE_SUMMARY: ${FACT}` })) });
  const first = await talk(t, api, { store });
  await first.session.send(`${FACT} Read the log part by part.`);
  await until(() => holding, 'the summary asked for', 60_000);
  const had = first.read.length;
  let next = first;
  if (how === 'a Stop') {
    await first.session.interrupt();
    t.diagnostic(`stopped: ${(await first.session.turnEnd()).status}`);
  } else {
    first.stop(new Error('the runner is gone'));
    await first.session.close().catch(() => {});
  }
  hold = false;
  step.again(1);
  if (how !== 'a Stop') next = await talk(t, api, { store });
  const before = api.requests.length;
  const end = await next.say('Go on, then say the code word.');
  assert.equal(end.status, 'completed', end.error);
  const after = api.requests.slice(before);
  t.diagnostic(after.map(({ kind, prompt }) => `${kind} ${prompt}`).join(', '));
  assert.match(after.at(-1).raw, /RED-SEVEN/, 'the conversation is known');
  assert.ok(first.read.length + (next === first ? 0 : next.read.length) >= had + 1);
  assert.ok(after.filter(({ kind }) => kind === 'summary').length <= 1);
});

test('a conversation its summary leaves large, taken up by a new process: a stretch of the window between two summaries, never one a step', { skip, timeout: 120_000 }, async (t) => {
  const store = memorySessionStore();
  const step = reads(9);
  const api = await gemini(t, { step, summary: async () => ({ text: `THE_SUMMARY: ${FACT} ${words(3, 60_000)}` }) });
  for (let taken = 0; taken < 2; taken++) {
    const { say, session } = await talk(t, api, { store });
    const before = api.requests.length;
    for (const message of ['Read the log part by part.', 'Read on.']) {
      const end = await say(message);
      assert.equal(end.status, 'completed', end.error);
      step.again(3);
    }
    const after = api.requests.slice(before);
    t.diagnostic(after.map(({ kind, prompt }) => `${kind} ${prompt}`).join(', '));
    const at = after.flatMap(({ kind }, n) => (kind === 'summary' ? [n] : []));
    assert.ok(at.length > 0 && at.length <= 3, `process ${taken + 1}: ${at.length}`);
    for (const [n, each] of at.entries()) if (n > 0) assert.ok(after[each - 1].prompt >= after[at[n - 1] + 1].prompt + WINDOW / 8, `process ${taken + 1}, summary ${n + 1}`);
    await session.close();
  }
});

test("a long conversation's first request, too large for what is left under the cap: refused in the cap's words, nothing sent, nothing booked", { skip, timeout: 120_000 }, async (t) => {
  const store = memorySessionStore();
  const step = reads(9);
  const api = await gemini(t, { step });
  const old = await talk(t, api, { store, window: null });
  assert.equal((await old.say(`${FACT} Read the log part by part.`)).status, 'completed');
  await old.session.close();
  const before = api.requests.length;
  const next = await talk(t, api, { store, cap: () => 0.002 });
  const end = await next.say('One more.');
  assert.match(`${end.error ?? ''}${next.events.filter(({ type }) => type === 'text').map(({ delta }) => delta).join('')}`, /spend_cap_reached/);
  assert.equal(api.requests.length, before);
  assert.equal(next.booked.length, 0);
});
