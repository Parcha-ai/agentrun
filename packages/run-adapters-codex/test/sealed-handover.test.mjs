// Sealed reasoning counts the same in the process that takes a run over as in the one that made it: each answer's record
// keeps the hashes of its sealed pieces, and a new process reads them before its first request. The Codex policy, the
// run's booking and its cap, one journal; the provider is a scripted fetch. No network.
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { modelPortFor, RUNNER_RECORDS } from '@parcha/agentrun-kernel';
import { startModelProxy } from '@parcha/agentrun-kernel/host';
import { beforeRequestOf, capRequestOf, noteFor } from '@parcha/agentrun-kernel/kernel/cap';
import { memorySessionStore } from '@parcha/agentrun-kernel/testing';
import { codexPolicy, usageOf } from '../dist/host/policy.js';

const KEY = 'session-key-for-tests';
const MODEL = 'gpt-6.1-sol';
const fixture = (name) => readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8');
const BASE = { ...JSON.parse(fixture('responses-request-recorded.json')), model: MODEL };
const SIZE = 6_000;
const PIECE_BYTES = Buffer.from(randomBytes(SIZE)).toString('base64').length;
const hashOf = (content) => createHash('sha256').update(content).digest('base64');

const piece = (n, size = SIZE) => ({ type: 'reasoning', id: `rs_${n}`, summary: [], encrypted_content: randomBytes(size).toString('base64') });
const call = (n) => ({ type: 'function_call', call_id: `call_${n}`, name: 'lookup', arguments: '{}' });
const result = (n) => ({ type: 'function_call_output', call_id: `call_${n}`, output: 'Paris.' });
const message = (text) => ({ type: 'message', role: 'user', content: [{ type: 'input_text', text }] });
/** The system prompt as Codex and OpenCode send it: a developer item at the head of the input (neither policy admits
 *  `instructions`). A replaced process changes it. */
const developer = (text) => ({ type: 'message', role: 'developer', content: [{ type: 'input_text', text }] });
const PROMPT = developer('You look things up.');
const RECOVERY = developer('Your previous turn was interrupted. You look things up.');
const reprompted = (carried) => carried.map((item) => (item.role === 'developer' ? RECOVERY : item));
const stream = (events) => events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join('');
/** An answer that made `items`, billed `input` and `output` tokens. */
const answered = (items, { input = 500_000, output = 250 } = {}) => stream([
  ...items.map((item) => ({ type: 'response.output_item.done', item })),
  { type: 'response.completed', response: { usage: { input_tokens: input, output_tokens: output } } },
]);

/** One process over `store`'s journal: a Codex model proxy booked in the run's records. `answers`: what the provider
 *  answers, in order. `more`: more of the booking's options. */
async function processOn(t, store, { answers = [], key = 'chat:c', ...more } = {}) {
  const asked = [];
  const events = [];
  const lines = [];
  const booking = await modelPortFor(await store.open(key), {
    key, onEvent: (event) => events.push(event), ...more,
    beforeRequest: (request) => { asked.push(request); return more.beforeRequest ? more.beforeRequest(request) : { holdUsd: 1 }; },
  });
  await booking.bookCut();
  const sent = [];
  const p = await startModelProxy({
    policy: codexPolicy({ model: MODEL, tools: ['lookup'] }), model: MODEL, origin: 'https://provider.invalid', credential: () => 'provider-secret',
    price: (_model, usage) => (usage.input + usage.cacheRead + usage.output) / 1e6,
    hooks: booking.models, log: (line, fields) => lines.push({ line, ...fields }),
    fetch: async (_url, init) => { sent.push(JSON.parse(init.body)); return new Response(answers.shift() ?? answered([]), { status: 200, headers: { 'content-type': 'text/event-stream' } }); },
  }, KEY);
  t.after(() => p.close());
  const send = async (input, fields = {}) => {
    const response = await fetch(new URL('/v1/responses', p.url), { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${KEY}`, accept: 'text/event-stream' }, body: JSON.stringify({ ...BASE, ...fields, input }) });
    await response.text();
    return response.status;
  };
  return { asked, events, lines, sent, send, bound: () => asked.at(-1).inputTokensMax };
}

/** A turn of three steps, each answer sealing a piece and calling a tool: the input its fourth request carries. */
async function threeSteps(t, store, { output = 250, input, key, pieces = [piece(1), piece(2), piece(3)], head = [] } = {}) {
  const run = await processOn(t, store, { key, answers: pieces.map((one, i) => answered([one, call(i + 1)], { input, output })) });
  const carried = [...head, ...BASE.input];
  for (let i = 0; i < 3; i++) {
    assert.equal(await run.send([...carried]), 200);
    carried.push(pieces[i], call(i + 1), result(i + 1));
  }
  return { run, pieces, carried };
}

/** What `carried` is bounded at by a process that never read the answers: every piece at its bytes. */
async function unknownBound(t, carried) {
  const fresh = await processOn(t, memorySessionStore());
  assert.equal(await fresh.send(carried), 200);
  return fresh.bound();
}

test('a process replaced in the middle of a turn bounds its first request as the old one would have', async (t) => {
  const store = memorySessionStore();
  const { run, carried, pieces } = await threeSteps(t, store);
  // The same turn over another journal, whose process lives on and sends the same request.
  const kept = await threeSteps(t, memorySessionStore(), { pieces });
  const replaced = await processOn(t, store);
  assert.equal(await replaced.send(carried), 200);
  assert.equal(await kept.run.send(carried), 200);
  assert.equal(replaced.bound(), kept.run.bound());
  assert.equal(run.asked.length, 3);
  assert.equal(await unknownBound(t, carried) - replaced.bound(), 3 * (PIECE_BYTES - 250));
});

test('after a clean hand-over, a later message another process takes is bounded the same', async (t) => {
  const store = memorySessionStore();
  const { run, pieces, carried } = await threeSteps(t, store);
  const last = piece(4);
  const closing = await processOn(t, store, { answers: [answered([last])] });
  assert.equal(await closing.send(carried), 200);
  const next = [...carried, last, message('And the capital of Spain?')];
  const later = await processOn(t, store);
  assert.equal(await later.send(next), 200);
  assert.equal(await unknownBound(t, next) - later.bound(), 4 * (PIECE_BYTES - 250), `${pieces.length + 1} pieces, each at its answer's output`);
  assert.equal(later.lines.find((line) => /input bound$/.test(line.line)).matched, 4);
  assert.equal(run.asked.length, 3);
});

test('a piece with no record counts at its bytes, and so does one altered on the way back; the others do not', async (t) => {
  const alter = (item) => ({ ...item, encrypted_content: `${item.encrypted_content.slice(0, -4)}AAAA` });
  for (const [what, inputOf, known] of [
    ['one with no record', ({ carried }) => [...carried, piece(9)], 3],
    ['one altered', ({ carried, pieces }) => carried.map((item) => (item === pieces[0] ? alter(item) : item)), 2],
  ]) {
    const store = memorySessionStore();
    const input = inputOf(await threeSteps(t, store));
    const later = await processOn(t, store);
    assert.equal(await later.send(input), 200, what);
    assert.equal(later.lines.find((line) => /input bound$/.test(line.line)).matched, known, what);
    assert.equal(await unknownBound(t, input) - later.bound(), known * (PIECE_BYTES - 250), what);
  }
});

/** A copy of `store`'s `chat:c` journal with each record's data passed through `change`. */
async function copyOf(store, change) {
  const copy = memorySessionStore();
  const records = await (await store.open('chat:c')).read();
  await (await copy.open('chat:c')).append(records.map((record) => ({ ...record, data: change(record) })));
  return copy;
}

test('records from before the change, and hashes that cannot be read, count at the bytes and break nothing', async (t) => {
  const store = memorySessionStore();
  const { carried } = await threeSteps(t, store);
  const bytes = await unknownBound(t, carried);
  for (const [what, sealed] of [['before the change', undefined], ['not a list', 'rs'], ['not hashes', [7, null, 'x', {}]]]) {
    const later = await processOn(t, await copyOf(store, (record) => {
      if (record.kind !== RUNNER_RECORDS.turn) return record.data;
      const { sealed: _sealed, ...rest } = record.data;
      return sealed === undefined ? rest : { ...rest, sealed };
    }));
    assert.equal(await later.send(carried), 200, what);
    assert.equal(later.bound(), bytes, what);
  }
});

test("another conversation's records are not read", async (t) => {
  const store = memorySessionStore();
  const { carried } = await threeSteps(t, store, { key: 'chat:other' });
  const later = await processOn(t, store);
  assert.equal(await later.send(carried), 200);
  assert.equal(later.bound(), await unknownBound(t, carried));
});

test('an answer keeps at most 128 hashes, and past them a piece counts at its bytes', async (t) => {
  const store = memorySessionStore();
  const pieces = Array.from({ length: 130 }, (_, i) => piece(i, 300));
  const first = await processOn(t, store, { answers: [answered(pieces)] });
  assert.equal(await first.send(BASE.input), 200);
  const records = await (await store.open('chat:c')).read();
  assert.deepEqual(records.find((record) => record.kind === RUNNER_RECORDS.turn).data.sealed, pieces.slice(0, 128).map((one) => hashOf(one.encrypted_content)));
  const later = await processOn(t, store);
  assert.equal(await later.send([...BASE.input, ...pieces]), 200);
  assert.equal(later.lines.find((line) => /input bound$/.test(line.line)).matched, 128);
});

test('a new process reads the newest 4,096 hashes, and older pieces count at their bytes', async (t) => {
  const store = memorySessionStore();
  const writer = await store.open('chat:c');
  const content = (i) => `sealed-${i}`;
  // 40 answers of 128 pieces each: 5,120 hashes, of which the newest 4,096 are the last 32 answers'.
  await writer.append(Array.from({ length: 40 }, (_, turn) => [
    { kind: RUNNER_RECORDS.request, data: { turn: turn + 1, model: MODEL, at: new Date(0).toISOString() } },
    { kind: RUNNER_RECORDS.turn, data: { turn: turn + 1, usd: 0, usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 }, sealed: Array.from({ length: 128 }, (_, i) => hashOf(content(turn * 128 + i))) } },
  ]).flat());
  const booking = await modelPortFor(writer, { key: 'chat:c' });
  const read = booking.models.sealedKept();
  const hashes = read.flatMap((answer) => answer.hashes);
  assert.equal(hashes.length, 4_096);
  assert.equal(hashes[0], hashOf(content(8 * 128)), 'oldest first');
  assert.equal(hashes.at(-1), hashOf(content(40 * 128 - 1)));
});

test("the figure is never below what the provider billed: a recorded session's usage, its process replaced", async (t) => {
  const store = memorySessionStore();
  const roundtrip = (n) => JSON.parse(fixture(`roundtrip-request-${n}.json`));
  const recorded = [1, 2, 3].map((n) => fixture(`roundtrip-stream-${n}.sse`));
  // The recorded answers, the first two with a sealed piece of their own, which the later requests carry back.
  const pieces = [piece(1), piece(2)];
  const withPiece = (sse, one) => `${stream([{ type: 'response.output_item.done', item: one }])}${sse}`;
  const first = await processOn(t, store, { answers: [withPiece(recorded[0], pieces[0]), withPiece(recorded[1], pieces[1])] });
  const input = (n) => [...roundtrip(n).input, ...pieces.slice(0, n - 1)];
  const { input: _input, ...fields } = roundtrip(1);
  for (const n of [1, 2]) assert.equal(await first.send(input(n), fields), 200);
  const replaced = await processOn(t, store);
  assert.equal(await replaced.send(input(3), fields), 200);
  // What the provider billed for the third request, and no more for the two pieces than their answers' output.
  const billed = (usage) => usage.input + usage.cacheRead + usage.cacheWrite;
  const third = billed(usageOf(recorded[2])) + usageOf(recorded[0]).output + usageOf(recorded[1]).output;
  assert.ok(replaced.bound() >= third, `bound ${replaced.bound()} under ${third}`);
  assert.ok(replaced.bound() < billed(usageOf(recorded[2])) + 2 * PIECE_BYTES);
});

test("with its system prompt changed over the replacement, the pieces still count at their answers' output", async (t) => {
  const store = memorySessionStore();
  const { carried } = await threeSteps(t, store, { head: [PROMPT] });
  const replaced = await processOn(t, store);
  assert.equal(await replaced.send(reprompted(carried)), 200);
  assert.equal(await unknownBound(t, reprompted(carried)) - replaced.bound(), 3 * (PIECE_BYTES - 250));
});

test('admission: replaced at a third of its cap with long input, the next message is admitted and no note comes; near the cap it comes once', async (t) => {
  const model = { id: MODEL, api: 'openai-responses', price: { input: 1, output: 1 }, outputCeiling: 4096 };
  const modelOf = () => model;
  const run = async (cap, prepared, input = 34_000) => {
    const state = { told: false, notes: 0 };
    let booking;
    const options = {
      beforeRequest: beforeRequestOf({ capUsd: () => cap, modelOf }),
      note: (name, request) => {
        const note = noteFor(capRequestOf('next', { ...request, model: name }, { modelOf }), { capUsd: cap, spentUsd: booking.spentUsd(), heldUsd: 0, costs: [], told: state.told });
        if (!note) return undefined;
        state.told = true;
        state.notes += 1;
        return note.words;
      },
    };
    const answers = [1, 2].map(() => answered([], { input, output: 300 }));
    const next = await processOn(t, prepared.store, { ...options, answers });
    booking = { spentUsd: () => next.events.reduce((sum, event) => sum + (event.usage?.usd ?? 0), prepared.spent) };
    return { next, state };
  };
  /** Three steps of long sealed reasoning, $0.10 spent: what a later process carries, and the run's journal. */
  const prepared = async () => {
    const store = memorySessionStore();
    const pieces = [piece(1, 90_000), piece(2, 90_000), piece(3, 90_000)];
    const first = await processOn(t, store, { answers: pieces.map((one, i) => answered([one, call(i + 1)], { input: 33_000, output: 300 })) });
    const carried = [PROMPT, ...BASE.input];
    for (let i = 0; i < 3; i++) {
      assert.equal(await first.send([...carried]), 200);
      carried.push(pieces[i], call(i + 1), result(i + 1));
    }
    return { store, carried: reprompted([...carried, message('Go on.')]), spent: 3 * 33_300 / 1e6 };
  };
  const roomy = await prepared();
  const far = await run(0.3, roomy);
  assert.equal(await far.next.send(roomy.carried), 200, 'admitted');
  assert.ok(far.next.bound() < 40_000, String(far.next.bound()));
  assert.equal(far.state.notes, 0);
  assert.equal(await far.next.send([...roomy.carried, message('And then?')]), 200, 'and goes on');

  const tight = await prepared();
  // Under three typical steps of it left: the wrap-up is due.
  const near = await run(tight.spent + 0.012, tight, 2_000);
  assert.equal(await near.next.send(tight.carried), 200);
  assert.equal(near.state.notes, 1);
  assert.equal(await near.next.send([...tight.carried, message('And then?')]), 200);
  assert.equal(near.state.notes, 1);
});

test('the hashes stay on the record: in no event, log line or request to the provider', async (t) => {
  const store = memorySessionStore();
  const { run, pieces, carried } = await threeSteps(t, store);
  const later = await processOn(t, store);
  assert.equal(await later.send(carried), 200);
  const hashes = pieces.map((one) => hashOf(one.encrypted_content));
  const records = await (await store.open('chat:c')).read();
  assert.deepEqual(records.filter((record) => record.kind === RUNNER_RECORDS.turn).slice(0, 3).map((record) => record.data.sealed), hashes.map((hash) => [hash]));
  const outside = JSON.stringify([run.events, run.lines, run.sent, later.events, later.lines, later.sent]);
  for (const hash of hashes) assert.ok(!outside.includes(hash));
});
