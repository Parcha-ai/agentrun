// Sealed reasoning counts the same in the process that takes a run over as in the one that made it: each answer's record
// keeps the hashes of its sealed pieces, and a new process reads them before its first request. The Codex policy, the
// run's booking and its cap, one journal; the provider is a scripted fetch. No network.
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { modelPortFor, RUNNER_RECORDS } from '@parcha/agentrun-kernel';
import { responsesInputAfterMark, responsesInputMark, startModelProxy } from '@parcha/agentrun-kernel/host';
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
async function processOn(t, store, { answers = [], key = 'chat:c', policy = codexPolicy({ model: MODEL, tools: ['lookup'] }), ...more } = {}) {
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
    policy, model: MODEL, origin: 'https://provider.invalid', credential: () => 'provider-secret',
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

// The rows a Responses client meets when another process takes its run.
const bytes = (value) => Buffer.byteLength(JSON.stringify(value), 'utf8');
const lineOf = (process) => process.lines.find((line) => /input bound$/.test(line.line));
const SAVED = PIECE_BYTES - 250;
/** What a provider bills for `input`, standing in: a token for every four bytes of all but the sealed pieces, and each
 *  piece at the output of its answer. */
const billFor = (input) => Math.ceil(bytes(input.map((item) => (item.type === 'reasoning' ? { ...item, encrypted_content: '' } : item))) / 4) + 250 * input.filter((item) => item.type === 'reasoning').length;
/** A history long enough that the last bill and what is added is a lower bound than a count of its own. */
const HISTORY = message('Read this. '.repeat(4_000));

/** Three steps over a long history, billed as `billFor` says, then what `after` asks of the old process. */
async function longRun(t, { head = [], more = {}, note } = {}) {
  const store = memorySessionStore();
  const pieces = [piece(1), piece(2), piece(3)];
  const carried = [...head, ...BASE.input, HISTORY];
  const inputs = [];
  for (let i = 0; i < 3; i++) {
    inputs.push([...carried]);
    carried.push(pieces[i], call(i + 1), result(i + 1));
  }
  const run = await processOn(t, store, { ...more, ...(note ? { note } : {}), answers: pieces.map((one, i) => answered([one, call(i + 1)], { input: billFor(inputs[i]) })) });
  for (const input of inputs) assert.equal(await run.send(input), 200);
  return { store, run, pieces, carried, billed: billFor(inputs[2]), last: inputs[2] };
}

/** The bound the last bill gives `input`, which appends to `last`: what it appends at its bytes, with the local count's
 *  margin for each item and the request. */
const fromBill = (billed, last, input) => billed + bytes(input.slice(last.length)) + 16 * (input.length - last.length) + 256;

test('killed in the middle of an answer: the next process counts every answered piece at its output, the cut one at its bytes', async (t) => {
  const { store, pieces } = await longRun(t);
  const cut = piece(4);
  let arrived;
  const streamed = new Promise((resolve) => (arrived = resolve));
  // The fourth answer streams its piece and never ends, and its process is never closed.
  const dying = await processOn(t, store, { answers: [new ReadableStream({ start: (stream_) => stream_.enqueue(new TextEncoder().encode(stream([{ type: 'response.output_item.done', item: cut }]))), pull: () => arrived() })] });
  const carried = [...BASE.input, HISTORY, pieces[0], call(1), result(1), pieces[1], call(2), result(2), pieces[2], call(3), result(3)];
  void dying.send(carried).catch(() => {});
  await streamed;
  const next = await processOn(t, store);
  assert.equal(await next.send([...carried, cut, message('Go on.')]), 200);
  assert.equal(lineOf(next).matched, 3);
  assert.ok(next.bound() < bytes(carried), String(next.bound()));
  assert.ok(next.bound() >= billFor([...carried, cut, message('Go on.')]));
});

test('a clean pause at the cap, then a raise: the new process admits the refused request by the known pieces', async (t) => {
  const model = { id: MODEL, api: 'openai-responses', price: { input: 1, output: 1 }, outputCeiling: 4096 };
  let cap = 1;
  const judge = () => beforeRequestOf({ capUsd: () => cap, modelOf: () => model });
  const { store, carried, run } = await longRun(t, { more: { beforeRequest: judge() } });
  cap = 0.001;
  assert.notEqual(await run.send(carried), 200, 'refused: paused at its cap');
  cap = 0.1;
  const raised = await processOn(t, store, { beforeRequest: judge() });
  assert.equal(await raised.send(carried), 200);
  assert.equal(lineOf(raised).matched, 3);
  assert.ok(raised.bound() >= billFor(carried));
});

test('a run at rest woken in a new process: the bill and what is added, the known pieces at their output', async (t) => {
  const { store, carried, billed, last, run } = await longRun(t);
  const woken = [...carried, message('And the capital of Spain?')];
  const later = await processOn(t, store);
  assert.equal(await later.send(woken), 200);
  assert.equal(run.asked.length, 3);
  assert.equal(lineOf(later).matched, 3);
  assert.equal(later.bound(), Math.min(fromBill(billed, last, woken), lineOf(later).local));
  assert.ok(later.bound() >= billFor(woken));
});

/** The Codex policy taking `instructions`, as a Responses client that sends its system prompt there does: every bound
 *  and count the policy states is its own. */
const instructed = () => {
  const codex = codexPolicy({ model: MODEL, tools: ['lookup'] });
  return { ...codex, apply: ({ instructions, ...rest }, route, context) => ({ ...codex.apply(rest, route, context), instructions }) };
};

test('the instructions changed: the recorded bound holds, a known piece at its output in place of its bytes', async (t) => {
  const store = memorySessionStore();
  const policy = instructed();
  const fields = { instructions: 'You look things up.' };
  const pieces = [piece(1), piece(2), piece(3)];
  const carried = [...BASE.input, HISTORY];
  const run = await processOn(t, store, { policy, answers: pieces.map((one, i) => answered([one, call(i + 1)], { input: 9_000 + 1_000 * i })) });
  let billed, last;
  for (let i = 0; i < 3; i++) {
    last = [...carried];
    billed = 9_000 + 1_000 * i;
    assert.equal(await run.send([...carried], fields), 200);
    carried.push(pieces[i], call(i + 1), result(i + 1));
  }
  const changed = { instructions: 'Your previous turn was interrupted. You look things up.' };
  const later = await processOn(t, store, { policy });
  assert.equal(await later.send(carried, changed), 200);
  const atBytes = fromBill(billed, last, carried) + carried.filter((item) => item.type === 'reasoning').slice(0, 2).reduce((sum, item) => sum + bytes(item), 0) + bytes(changed.instructions);
  assert.equal(lineOf(later).by, 'recorded_prompt_changed');
  assert.equal(later.bound(), atBytes - 3 * SAVED);
  assert.ok(later.bound() < lineOf(later).local, `under its own count ${lineOf(later).local}`);
});

test('the last recorded request carried a note: the pieces that may come back count at their output', async (t) => {
  let asked = 0;
  const { store, carried, billed, last } = await longRun(t, { note: () => (++asked === 3 ? 'Wrap up now.' : undefined) });
  const next = [...carried, message('Go on.')];
  const later = await processOn(t, store);
  assert.equal(await later.send(next), 200);
  const atBytes = fromBill(billed, last, next) + next.filter((item) => item.type === 'reasoning').slice(0, 2).reduce((sum, item) => sum + bytes(item), 0);
  assert.equal(lineOf(later).by, 'recorded');
  assert.equal(later.bound(), atBytes - 3 * SAVED);
  assert.ok(later.bound() >= billFor(next));
});

test('an earlier item that differs: the own count is used, known pieces still at their output, and the line says the mark was not used', async (t) => {
  const { store, carried } = await longRun(t, { head: [PROMPT] });
  const later = await processOn(t, store);
  assert.equal(await later.send(reprompted(carried)), 200);
  assert.deepEqual([lineOf(later).by, lineOf(later).mark, lineOf(later).matched], ['local', 'changed', 3]);
});

test('the line says why a recorded mark was not used: fewer items, a figure no lower, a file, no bill', async (t) => {
  // A file leaves a Codex request unmeasured, with no line: that word, and a record with no bill, at the function.
  const marked = { mark: responsesInputMark({ model: MODEL, input: [message('a')] }), inputTokens: 10 };
  const word = (recorded, input) => { const context = {}; assert.equal(responsesInputAfterMark(recorded, { model: MODEL, input }, context), undefined); return context.unused; };
  assert.equal(word(marked, [message('a'), { type: 'message', role: 'user', content: [{ type: 'input_file', file_id: 'file-1' }] }]), 'file');
  assert.equal(word({ ...marked, inputTokens: 0 }, [message('a')]), 'bill');
  for (const [word, inputOf] of [
    ['shorter', ({ last }) => last.slice(0, 2)],
    ['higher', ({ carried }) => [...carried, message('x '.repeat(100_000))]],
  ]) {
    const made = await longRun(t);
    const later = await processOn(t, made.store);
    assert.equal(await later.send(inputOf(made)), 200, word);
    assert.equal(lineOf(later).mark, word);
  }
});

test('a next request really larger than the last is never bounded below its bill', async (t) => {
  const { store, carried, billed } = await longRun(t);
  const grown = [...carried, call(4), { ...result(4), output: 'The answer is long. '.repeat(20_000) }];
  const later = await processOn(t, store);
  assert.equal(await later.send(grown), 200);
  assert.ok(billFor(grown) > 2 * billed, 'it is far larger than the last one');
  assert.ok(later.bound() >= billFor(grown), `${later.bound()} under ${billFor(grown)}`);
});
