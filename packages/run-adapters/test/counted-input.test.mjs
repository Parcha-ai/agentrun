// What a request's input is counted at, for the wrap-up's note and what a run keeps back (BeforeRequest.inputTokensCounted):
// the bill of the request it grew from and what its recorded size grew by (a text's twice, a local count's four times), read from the run's records, and
// never above the bound its bytes give. With nothing to go by there is no figure, and the bound stands.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { modelPortFor } from '@parcha/agentrun-kernel';
import { textInputSize } from '../dist/host/input-size.js';
import { memorySessionStore } from '@parcha/agentrun-kernel/testing';

const BOUND = 40_000;
/** One process over `store`'s journal: `ask` admits a request and says what it was counted at, `noted` what its note was. */
async function onceMore(store) {
  let counted;
  let noted;
  const booking = await modelPortFor(await store.open('chat:c'), {
    key: 'chat:c',
    beforeRequest: (request) => { counted = request.inputTokensCounted; return { holdUsd: 1 }; },
    note: (_model, request) => { noted = request?.inputTokensCounted; return undefined; },
  });
  const ask = async (size, extra = {}) => {
    const ticket = await booking.models.beforeRequest({ model: 'm', inputTokensMax: BOUND, ...(size === undefined || size === null ? {} : { inputSize: typeof size === 'number' ? { by: 'text', n: size } : size }), ...extra });
    return { ticket, counted };
  };
  const answer = (ticket, billed, usage = {}) => booking.models.afterRequest({ input: billed, output: 1, cacheRead: 0, usd: 0.001, ...usage }, ticket, { end: 'answered', usd: 0.001 });
  const note = (size, extra = {}) => { booking.models.note('m', { inputTokensMax: BOUND, inputSize: { by: 'text', n: size }, ...extra }); return noted; };
  return { booking, ask, answer, note };
}
/** A journal holding one answered request of size `n`, billed `billed`. */
async function after(n = 1_000, billed = 250, extra = {}) {
  const store = memorySessionStore();
  const one = await onceMore(store);
  await one.answer((await one.ask(n, extra)).ticket, billed);
  return store;
}
const countedAt = async (store, size, extra) => (await (await onceMore(store)).ask(size, extra)).counted;

test('with nothing answered there is no figure', async () => {
  assert.equal(await countedAt(memorySessionStore(), 1_000), undefined);
});

test('a later process counts from the records: the bill, twice the growth of a text and 4, four times that of a local count; no larger is the bill; never above the bound', async () => {
  assert.equal(await countedAt(await after(), 1_100), 250 + 200 + 4);
  assert.equal(await countedAt(await after(), 1_000), 250);
  assert.equal(await countedAt(await after(), 600), 250);
  assert.equal(await countedAt(await after(), 1_000_000), BOUND);
  assert.equal(await countedAt(await after({ by: 'local', n: 1_000 }), { by: 'local', n: 1_100 }), 654);
});

test('admission still gets the bound its bytes give: the figure is beside it, never in its place', async () => {
  const seen = [];
  const booking = await modelPortFor(await (await after()).open('chat:c'), { key: 'chat:c', beforeRequest: (request) => { seen.push([request.inputTokensMax, request.inputTokensCounted]); return { holdUsd: 1 }; } });
  const ticket = await booking.models.beforeRequest({ model: 'm', inputTokensMax: BOUND, inputSize: { by: 'text', n: 1_100 } });
  assert.deepEqual(seen, [[BOUND, 454]]);
  assert.equal(ticket.inputTokensCounted, 454, 'the ticket says it too, for what the host keeps back once the request is admitted');
});

test('the note is counted by the same figure', async () => {
  const two = await onceMore(await after());
  assert.equal(two.note(1_100), 454);
  assert.equal(two.note(1_000_000), BOUND);
  assert.equal(two.note(1_100, { conversation: 'other' }), undefined);
});

test('another kind of size, model, conversation, thread or host, a side request, or no size: no figure', async () => {
  const cases = [['another kind', { by: 'local', n: 1_100 }], ['another model', 1_100, { model: 'n' }], ['another conversation', 1_100, { conversation: 'child' }], ['another thread', 1_100, { thread: 't' }],
    ['a host request', 1_100, { host: 'node' }], ['a side request', 1_100, { side: true }], ['an unanswered one with no conversation', 1_100, { unanswered: true }], ['no size', undefined],
    ['a size of 0', { by: 'text', n: 0 }], ['a size that is no number', { by: 'text', n: Number.NaN }], ['a kind unknown', { by: 'words', n: 5 }]];
  for (const [name, size, extra] of cases) assert.equal(await countedAt(await after(), size, extra), undefined, name);
});

test('a count its provider gave of the request stands: no figure is taken from an earlier bill', async () => {
  const two = await onceMore(await after());
  assert.equal(two.note(1_100, { inputByProvider: true }), undefined);
  assert.equal((await two.ask(1_100, { inputByProvider: true })).counted, undefined);
});

test('a request between, of a sub-agent or beside the turn, is no base and takes none away', async () => {
  for (const extra of [{ conversation: 'child', unanswered: true }, { side: true }, { host: 'node' }, { unanswered: true }]) {
    const store = await after();
    const one = await onceMore(store);
    await one.answer((await one.ask(9_000, extra)).ticket, 8_000);
    assert.equal(await countedAt(store, 1_100), 454, JSON.stringify(extra));
  }
});

test('a request that got no bill is no base: the last billed one stays', async () => {
  const ends = [['no usage', (one, ticket) => one.answer(ticket, 0)], ['never sent', (one, ticket) => one.booking.models.afterRequest({ input: 0, output: 0, cacheRead: 0, usd: 0 }, ticket, { end: 'nothing', label: 'never_left' })],
    ['stopped', (one, ticket) => one.booking.models.afterRequest({ input: 0, output: 0, cacheRead: 0, usd: null }, ticket, { end: 'stopped', streamedTokens: 10, writtenTokens: 3 })]];
  for (const [name, end] of ends) {
    const store = await after();
    const one = await onceMore(store);
    await end(one, (await one.ask(5_000)).ticket);
    assert.equal(await countedAt(store, 1_100), 454, name);
  }
});

test('four times what a size grew by is no less than the bytes added, so twice is a token for every two: text outside ASCII and a picture too', async () => {
  const policy = { id: 'p', serverInputOverhead: () => 0 };
  const sizeOf = (content) => {
    const body = { messages: [{ role: 'user', content }] };
    const sent = JSON.stringify(body);
    return { n: textInputSize(policy, body, sent, Buffer.byteLength(sent)).n, bytes: Buffer.byteLength(sent) };
  };
  const word = { type: 'text', text: 'word' };
  const before = sizeOf([word]);
  for (const added of ['plain words '.repeat(50), 'é'.repeat(300), '漢字'.repeat(300), '🙂'.repeat(300), '"\n\\'.repeat(100), 'a']) {
    const grown = sizeOf([word, { type: 'text', text: added }]);
    assert.ok(4 * (grown.n - before.n) + 4 >= grown.bytes - before.bytes, `${added.slice(0, 6)}: ${JSON.stringify({ before, grown })}`);
  }
  const data = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJ'.repeat(40);
  const picture = sizeOf([word, { type: 'image', source: { type: 'base64', media_type: 'image/png', data } }]);
  assert.ok(picture.n > before.n, JSON.stringify({ before, picture }));
});

/** What a later process's records say the model has written at most, after a first process asked one request per row. */
async function mostAfter(rows, of = {}) {
  const store = memorySessionStore();
  const one = await onceMore(store);
  for (const [output, extra = {}, size = 1_000, end] of rows) {
    const { ticket } = await one.ask(size, extra);
    if (end) await end(one, ticket);
    else await one.answer(ticket, 250, { output });
  }
  return (await onceMore(store)).booking.models.outputMost('m', of);
}

test('the most a recorded answer wrote is the largest of the answers of its own, on this model, conversation and thread', async () => {
  assert.equal(await mostAfter([]), undefined);
  assert.equal(await mostAfter([[700], [2_000], [90]]), 2_000);
  assert.equal(await mostAfter([[700, { conversation: 'child' }]], { conversation: 'child' }), 700);
  assert.equal(await mostAfter([[700, { thread: 't' }]], { thread: 't' }), 700);
});

test('an answer that is not its own, or has no bill, or no recorded size, is not counted', async () => {
  const others = [['beside the turn', { side: true }], ['a host request', { host: 'node' }], ['unanswered', { unanswered: true }], ['another model', { model: 'n' }],
    ['another conversation', { conversation: 'child' }], ['another thread', { thread: 't' }]];
  for (const [name, extra] of others) assert.equal(await mostAfter([[700], [9_000, extra]]), 700, name);
  assert.equal(await mostAfter([[700], [9_000, {}, null]]), 700, 'no size');
  assert.equal(await mostAfter([[700], [0, {}, 1_000, (one, ticket) => one.booking.models.afterRequest({ input: 0, output: 0, cacheRead: 0, usd: null }, ticket, { end: 'stopped', streamedTokens: 10, writtenTokens: 9_000 })]]), 700, 'stopped');
});

test("a process does not count its own answers there: the model proxy reads those itself", async () => {
  const one = await onceMore(memorySessionStore());
  await one.answer((await one.ask(1_000)).ticket, 250, { output: 700 });
  assert.equal(one.booking.models.outputMost('m', {}), undefined);
});
