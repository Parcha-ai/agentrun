// One booking rule (booking.ts) for a request the model proxy forwards under a cap, through the runner's booking: never
// under-count. A gateway that gave up (504, 524) books the hold, since the provider was still at work. A request refused
// at connect never left: nothing. An error answer cut part way is still an error answer: nothing. Any other failure once
// the request left books the hold, and a later process reads the figure the first one booked, as written. An error answer
// passes on the provider's retry headers, so the client's retry waits as long as the provider asked. No network: the
// provider is a scripted fetch.
import assert from 'node:assert/strict';
import { request } from 'node:http';
import { test } from 'node:test';
import { modelPortFor, RUNNER_RECORDS, sessionSpendOf } from '@parcha/agentrun-kernel';
import { startModelProxy } from '@parcha/agentrun-kernel/host';
import { memorySessionStore } from '@parcha/agentrun-kernel/testing';

const KEY = 'session-key-for-tests';
const HOLD = 0.25;
const policy = {
  id: 'test',
  routes: [{ method: 'POST', path: '/v1/test' }],
  keyOf: (headers) => String(headers.authorization ?? '').replace(/^Bearer /, ''),
  authHeaders: (credential) => ({ authorization: `Bearer ${credential}` }),
  apply: (body) => ({ ...body, model: 'session-model' }),
  usageOf: (text) => (/"usage":\{"in":(\d+),"out":(\d+)\}/.exec(text) ? { input: 7, output: 2, cacheRead: 0 } : undefined),
};
/** A fetch error as undici gives it: a TypeError with the socket's code on its cause. */
const refusedWith = (code) => async () => { throw Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error(code), { code }) }); };
/** A response whose body starts, then fails. */
const cut = (status) => async () => new Response(new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode('data: {"delta":"hi"}\n\n')); c.error(new Error('cut')); } }), { status, headers: { 'content-type': 'text/event-stream' } });

/** A booking's model hooks with the request's end watched: `ends` gets each end as the proxy says it, and `settled`
 *  settles once the booking's afterRequest has run for it (its figure booked), so a test reads the booking then, never
 *  on a poll of the store. */
function watched(models) {
  const ends = [];
  let done;
  const settled = new Promise((resolve) => (done = resolve));
  const hooks = { ...models, afterRequest: async (usage, ticket, ended) => {
    ends.push(ended);
    try {
      return await models.afterRequest(usage, ticket, ended);
    } finally {
      done();
    }
  } };
  return { hooks, ends, settled };
}

/** One request through the proxy into the runner's booking (holding HOLD for it), with `fetch` as the provider; the store,
 *  for a later process to read. */
async function booked(t, fetch, store = memorySessionStore()) {
  const booking = await modelPortFor(await store.open('chat:b'), { key: 'chat:b', beforeRequest: () => ({ holdUsd: HOLD }) });
  const { hooks, settled } = watched(booking.models);
  const p = await startModelProxy({ policy, model: 'session-model', origin: 'https://provider.invalid', credential: () => 'provider-secret', hooks, price: () => 0.001, log: () => {}, fetch }, KEY);
  t.after(() => p.close());
  const { hostname, port } = new URL(p.url);
  await new Promise((resolve) => {
    const req = request({ host: hostname, port, method: 'POST', path: '/v1/test', headers: { 'content-type': 'application/json', authorization: `Bearer ${KEY}` } }, (res) => { res.resume(); res.on('end', resolve); res.on('error', resolve); });
    req.on('error', resolve);
    req.end('{}');
  });
  await settled;
  return { booking, store };
}
const later = async (store) => (await modelPortFor(await store.open('chat:b'), { key: 'chat:b', beforeRequest: () => ({ holdUsd: HOLD }) })).spentUsd();

test('withdrawPending cannot confirm completion while a request write is in flight', async () => {
  const store = memorySessionStore();
  const writer = await store.open('chat:ending');
  const writing = Promise.withResolvers();
  const confirmed = Promise.withResolvers();
  const stopped = new Error('the run is ending');
  let closed = false;
  const booking = await modelPortFor(writer, {
    key: writer.key,
    deferRequestReady: true,
    stopped: () => closed ? stopped : undefined,
    append(records) {
      const saved = writer.append(records);
      if (!records.some(({ kind }) => kind === RUNNER_RECORDS.request)) return saved;
      void saved.then(writing.resolve, writing.reject);
      return confirmed.promise;
    },
  });
  const admission = assert.rejects(booking.models.beforeRequest({ model: 'm' }), stopped);
  await writing.promise;
  closed = true;
  confirmed.resolve();
  const complete = await booking.withdrawPending();
  await admission;
  assert.equal(complete, false, 'the request write was unconfirmed when withdrawal began');
  assert.deepEqual((await writer.read()).filter(({ kind }) => kind === RUNNER_RECORDS.turn).map(({ data }) => data), [
    { turn: 1, usd: 0, unsent: true },
  ]);
});

test("a gateway's 504 or 524 books the hold: the provider was still at work when the gateway gave up, and bills it; a later process reads the same", async (t) => {
  for (const status of [504, 524]) {
    const { booking, store } = await booked(t, async () => new Response('upstream timed out', { status }));
    assert.equal(booking.spentUsd(), HOLD, `${status}: booked at the hold`);
    assert.equal(await later(store), HOLD, `${status}: read again at the hold`);
  }
});

test('a request refused at connect (ECONNREFUSED, ENOTFOUND, EHOSTUNREACH) never left: it books nothing', async (t) => {
  for (const code of ['ECONNREFUSED', 'ENOTFOUND', 'EHOSTUNREACH']) {
    const { booking } = await booked(t, refusedWith(code));
    assert.equal(booking.spentUsd(), 0, `${code}: nothing`);
  }
});

test("an error answer whose body is cut part way is an error answer: it books nothing, as a whole one does", async (t) => {
  const { booking } = await booked(t, cut(500));
  assert.equal(booking.spentUsd(), 0);
});

test('a guard: a reset once the request left, an error answer, and an answer cut part way book as before (the hold, nothing, the hold)', async (t) => {
  assert.equal((await booked(t, refusedWith('ECONNRESET'))).booking.spentUsd(), HOLD, 'a reset: the hold');
  assert.equal((await booked(t, async () => new Response('slow down', { status: 429 }))).booking.spentUsd(), 0, 'a 429: nothing');
  assert.equal((await booked(t, cut(200))).booking.spentUsd(), HOLD, 'an answer cut part way: the hold');
});

/** The status and headers the client gets for one request through the proxy, with `fetch` as the provider. */
async function answered(t, fetch) {
  const p = await startModelProxy({ policy, model: 'session-model', origin: 'https://provider.invalid', credential: () => 'provider-secret', hooks: { beforeRequest: async () => ({}), afterRequest: async () => {} }, price: () => 0.001, log: () => {}, fetch }, KEY);
  t.after(() => p.close());
  const { hostname, port } = new URL(p.url);
  return new Promise((resolve, reject) => {
    const req = request({ host: hostname, port, method: 'POST', path: '/v1/test', headers: { 'content-type': 'application/json', authorization: `Bearer ${KEY}` } }, (res) => { res.resume(); res.on('end', () => resolve({ status: res.statusCode, headers: res.headers })); });
    req.on('error', reject);
    req.end('{}');
  });
}
const RETRY = { 'retry-after': '1', 'retry-after-ms': '1000', 'x-should-retry': 'true' };

test("an error answer passes on the provider's word on asking again (retry-after, retry-after-ms, x-should-retry), so the client's retry waits as asked; its other headers stay behind", async (t) => {
  for (const status of [429, 503]) {
    const { status: got, headers } = await answered(t, async () => new Response('{"error":{"message":"fleet capacity exhausted"}}', { status, headers: { 'content-type': 'application/json', ...RETRY, 'set-cookie': 'session=provider-cookie', 'x-provider-internal': 'kept back' } }));
    assert.equal(got, status);
    for (const [name, value] of Object.entries(RETRY)) assert.equal(headers[name], value, `${status}: ${name} passed on`);
    assert.equal(headers['set-cookie'], undefined, `${status}: a cookie stays behind`);
    assert.equal(headers['x-provider-internal'], undefined, `${status}: another header stays behind`);
  }
});

test("a guard: an answer that is no error passes on no retry header, as before", async (t) => {
  const { status, headers } = await answered(t, async () => new Response('{"usage":{"in":1,"out":1}}', { status: 200, headers: { 'content-type': 'application/json', ...RETRY } }));
  assert.equal(status, 200);
  for (const name of Object.keys(RETRY)) assert.equal(headers[name], undefined, `${name} not passed on`);
});

test('a guard: a record from before the booking rule (no booked figure) is read as it always was', async () => {
  const store = memorySessionStore();
  const writer = await store.open('chat:b');
  await writer.append([{ kind: RUNNER_RECORDS.request, data: { turn: 1, model: 'm', heldUsd: HOLD } }, { kind: RUNNER_RECORDS.turn, data: { turn: 1, usd: null, input: 0, output: 0, cacheRead: 0 } }]);
  assert.equal(await later(store), HOLD, 'an unknown cost at its hold, as before');
});

/** The text of a server-sent event's data, as JSON (the content and reasoning readers below). */
const dataOf = (event) => JSON.parse(event.split('\n').filter((l) => l.startsWith('data:')).map((l) => l.slice(5).trimStart()).join('\n'));
/** A policy whose reasoning streams only as a summary: it says the body's hidden budget, and reads each event's content
 *  (summary and text) and its reasoning, never the framing around them. */
const HIDDEN = 2_000;
const summarized = {
  ...policy,
  reasoningHidden: () => HIDDEN,
  // A speed no model reaches: the time it was open bounds nothing, and once its content streamed none of the budget counts.
  outputTokensPerSecondMost: () => 1e12,
  reasoningBytesOf: (event) => Buffer.byteLength(dataOf(event).summary ?? ''),
  contentBytesOf: (event) => { const data = dataOf(event); return Buffer.byteLength(data.summary ?? '') + Buffer.byteLength(data.text ?? ''); },
};

test("a request its client stops part way once its content streamed books what its content streamed and nothing of its hidden reasoning budget, as the proxy's stop fields say it, never the wire's bytes; a later process reads the same", async (t) => {
  const [summary, text] = ['Weighing the two readings', 'The answer so far: 思考'];
  const stream = Buffer.from(`event: summary\ndata: ${JSON.stringify({ id: 'resp_0123456789', sequence_number: 1, summary })}\n\nevent: text\ndata: ${JSON.stringify({ id: 'resp_0123456789', sequence_number: 2, text })}\n\n`);
  // What a stop counts at, as serve's cap counts it: what streamed and the 1,024-token allowance, at $10 a million.
  const stoppedUsd = (tokens) => (tokens + 1_024) * 10 / 1e6;
  const store = memorySessionStore();
  const booking = await modelPortFor(await store.open('chat:b'), { key: 'chat:b', beforeRequest: () => ({ holdUsd: HOLD, stoppedUsd }) });
  const { hooks, settled } = watched(booking.models);
  const p = await startModelProxy({ policy: summarized, model: 'session-model', origin: 'https://provider.invalid', credential: () => 'provider-secret', hooks, price: () => 0.001, log: () => {}, fetch: async (_url, init) => new Response(new ReadableStream({
    start(c) { c.enqueue(new Uint8Array(stream)); init.signal.addEventListener('abort', () => c.error(new Error('aborted')), { once: true }); },
  }), { status: 200, headers: { 'content-type': 'text/event-stream' } }) }, KEY);
  t.after(() => p.close());
  const { hostname, port } = new URL(p.url);
  await new Promise((resolve) => {
    const req = request({ host: hostname, port, method: 'POST', path: '/v1/test', headers: { 'content-type': 'application/json', authorization: `Bearer ${KEY}` } }, (res) => {
      let read = 0;
      res.on('data', (chunk) => { read += chunk.length; if (read >= stream.length) { req.destroy(); resolve(); } });
      res.on('error', resolve);
      res.on('close', resolve);
    });
    req.on('error', resolve);
    req.end('{}');
  });
  await settled;
  const content = Buffer.byteLength(summary) + Buffer.byteLength(text);
  const want = stoppedUsd(content);
  assert.ok(want < HOLD && stream.length !== content, 'the case tells the figures apart: within the hold, and the wire is not the content');
  assert.equal(Math.round(booking.spentUsd() * 1e9) / 1e9, Math.round(want * 1e9) / 1e9, "the stop's content, and nothing of the budget");
  assert.equal(Math.round((await later(store)) * 1e9) / 1e9, Math.round(want * 1e9) / 1e9, 'read again at the same figure');
});

test("an answer that streams its content and ends whole with no usage says what streamed, its content and nothing of its hidden reasoning budget, and is booked by it", async (t) => {
  const [summary, text] = ['Weighing the two readings', 'The answer, whole: 思考'];
  const stream = Buffer.from(`event: summary\ndata: ${JSON.stringify({ id: 'resp_0123456789', sequence_number: 1, summary })}\n\nevent: text\ndata: ${JSON.stringify({ id: 'resp_0123456789', sequence_number: 2, text })}\n\n`);
  const stoppedUsd = (tokens) => (tokens + 1_024) * 10 / 1e6;
  const store = memorySessionStore();
  const booking = await modelPortFor(await store.open('chat:n'), { key: 'chat:n', beforeRequest: () => ({ holdUsd: HOLD, stoppedUsd }) });
  const { hooks, ends, settled } = watched(booking.models);
  // The provider ends the stream itself, with no usage in it: an answer, its cost unknown.
  const p = await startModelProxy({ policy: summarized, model: 'session-model', origin: 'https://provider.invalid', credential: () => 'provider-secret', hooks, price: () => 0.001, log: () => {}, fetch: async () => new Response(new Uint8Array(stream), { status: 200, headers: { 'content-type': 'text/event-stream' } }) }, KEY);
  t.after(() => p.close());
  const { hostname, port } = new URL(p.url);
  await new Promise((resolve) => {
    const req = request({ host: hostname, port, method: 'POST', path: '/v1/test', headers: { 'content-type': 'application/json', authorization: `Bearer ${KEY}` } }, (res) => { res.resume(); res.on('end', resolve); res.on('error', resolve); });
    req.on('error', resolve);
    req.end('{}');
  });
  await settled;
  const content = Buffer.byteLength(summary) + Buffer.byteLength(text);
  assert.deepEqual(ends, [{ end: 'answered', usd: null, streamedTokens: content }], 'its content, and nothing of its 2,000-token budget');
  assert.ok(stoppedUsd(content) < HOLD, 'setup: below its hold, so the count decides the figure');
  assert.equal(Math.round(booking.spentUsd() * 1e9) / 1e9, Math.round(stoppedUsd(content) * 1e9) / 1e9, 'booked by what streamed');
});

/** One request whose client hangs up once it has the answer's first piece (`first`, a string, or several pieces the
 *  provider sends one by one as network chunks), over a route's own fetch (serve's model-route: pi-ai's stream ends on
 *  its abort in an error event, and the route closes it cleanly, never throwing): on the proxy's abort, the provider's
 *  stream writes `onAbort` and ends. What the request was booked at, and its end. */
async function hungUpOnRoute(t, first, onAbort) {
  const store = memorySessionStore();
  const booking = await modelPortFor(await store.open('chat:b'), { key: 'chat:b', beforeRequest: () => ({ holdUsd: HOLD }) });
  const { hooks, ends, settled } = watched(booking.models);
  const p = await startModelProxy({ policy, model: 'session-model', origin: 'https://provider.invalid', credential: () => 'provider-secret', hooks, price: () => 0.001, log: () => {}, fetch: async (_url, init) => new Response(new ReadableStream({
    start(c) {
      for (const piece of [first].flat()) c.enqueue(new TextEncoder().encode(piece));
      init.signal.addEventListener('abort', () => { c.enqueue(new TextEncoder().encode(onAbort)); c.close(); }, { once: true });
    },
  }), { status: 200, headers: { 'content-type': 'text/event-stream' } }) }, KEY);
  t.after(() => p.close());
  const { hostname, port } = new URL(p.url);
  await new Promise((resolve) => {
    const req = request({ host: hostname, port, method: 'POST', path: '/v1/test', headers: { 'content-type': 'application/json', authorization: `Bearer ${KEY}` } }, (res) => {
      res.once('data', () => { req.destroy(); resolve(); });
      res.on('error', resolve);
      res.on('close', resolve);
    });
    req.on('error', resolve);
    req.end('{}');
  });
  await settled;
  return { ends, spent: booking.spentUsd(), store };
}

test("a route's stream that ends cleanly on the proxy's abort, once its client hung up part way, is a stop: ended stopped, booked at the hold, never an answer", async (t) => {
  const aborted = 'event: error\ndata: {"type":"error","error":{"type":"aborted","message":"Request was aborted"}}\n\n';
  const { ends, spent, store } = await hungUpOnRoute(t, 'data: {"delta":"hi"}\n\n', aborted);
  assert.equal(ends.length, 1, JSON.stringify(ends));
  assert.equal(ends[0].end, 'stopped', JSON.stringify(ends[0]));
  assert.equal(spent, HOLD, 'a stop with no price for what streamed: the hold');
  assert.equal(await later(store), HOLD, 'read again at the hold');
});

test("a request in flight when its client hangs up (a CLI harness stopped by a person's cancel) costs what it was booked at: the session's cost is that figure, never unknown; at the hold, an upper bound", async (t) => {
  // A cancel kills the harness, whose request the proxy was streaming: the provider bills what it streamed and reports no
  // usage for it, so a cost unknown would bill it $0 to a host that bills by the run's cost.
  const aborted = 'event: error\ndata: {"type":"error","error":{"type":"aborted","message":"Request was aborted"}}\n\n';
  const { spent, store } = await hungUpOnRoute(t, 'data: {"delta":"hi"}\n\n', aborted);
  assert.equal(spent, HOLD, 'no price for what streamed: counted at its hold');
  const records = await store.read('chat:b');
  assert.deepEqual(sessionSpendOf(records).cost, { usd: HOLD, soFarUsd: HOLD, unpriced: 0, atMost: 1 }, 'its cost is its hold, the most it can have cost: known, an upper bound');
});

test("a request in flight when its client hangs up, priced by what streamed, costs that figure: the session's cost is known, an estimate below its hold", async (t) => {
  const stream = Buffer.from(`event: text\ndata: ${JSON.stringify({ id: 'resp_0123456789', sequence_number: 1, text: 'Half an answer' })}\n\n`);
  const stoppedUsd = (tokens) => (tokens + 1_024) * 10 / 1e6;
  const store = memorySessionStore();
  const booking = await modelPortFor(await store.open('chat:b'), { key: 'chat:b', beforeRequest: () => ({ holdUsd: HOLD, stoppedUsd }) });
  const { hooks, settled } = watched(booking.models);
  const p = await startModelProxy({ policy: summarized, model: 'session-model', origin: 'https://provider.invalid', credential: () => 'provider-secret', hooks, price: () => 0.001, log: () => {}, fetch: async (_url, init) => new Response(new ReadableStream({
    start(c) { c.enqueue(new Uint8Array(stream)); init.signal.addEventListener('abort', () => c.error(new Error('aborted')), { once: true }); },
  }), { status: 200, headers: { 'content-type': 'text/event-stream' } }) }, KEY);
  t.after(() => p.close());
  const { hostname, port } = new URL(p.url);
  await new Promise((resolve) => {
    const req = request({ host: hostname, port, method: 'POST', path: '/v1/test', headers: { 'content-type': 'application/json', authorization: `Bearer ${KEY}` } }, (res) => {
      let read = 0;
      res.on('data', (chunk) => { read += chunk.length; if (read >= stream.length) { req.destroy(); resolve(); } });
      res.on('error', resolve);
      res.on('close', resolve);
    });
    req.on('error', resolve);
    req.end('{}');
  });
  await settled;
  const spent = booking.spentUsd();
  assert.ok(spent > 0 && spent < HOLD, `an estimate below the hold: ${spent}`);
  const records = await store.read('chat:b');
  const turn = records.find((r) => r.kind === RUNNER_RECORDS.turn)?.data;
  assert.equal(turn?.rule, 'stopped', JSON.stringify(turn));
  assert.deepEqual(sessionSpendOf(records).cost, { usd: spent, soFarUsd: spent, unpriced: 0 }, 'its cost is the stop figure, known');
});

test("an error event the provider's stream ends in, raced by its client hanging up before any content, is the stop's, never a refusal: not booked at $0", async (t) => {
  // A rate limit in the stream's last event with nothing before it reads as the provider's refusal (booked at nothing),
  // but its client had left and the proxy had aborted: what ended it is unknown, so it is booked as the stop it is.
  const refusal = 'data: {"type":"error","error":{"type":"rate_limit_error","message":"slow down"}}\n\n';
  const { ends, spent } = await hungUpOnRoute(t, 'event: ping\ndata: {"type":"ping"}\n\n', refusal);
  assert.equal(ends.length, 1, JSON.stringify(ends));
  assert.equal(ends[0].end, 'stopped', JSON.stringify(ends[0]));
  assert.notEqual(spent, 0, 'never booked at $0');
  assert.equal(spent, HOLD);
});

test("a provider's refusal inside its stream (a rate limit before any content) that its client reads and then hangs up on is the provider's refusal: booked at $0, never as a stop", async (t) => {
  // The other order: the provider's error event is the stream's first piece, read before the client had any of it; the
  // client reads it and leaves while the provider still holds the stream open, so the proxy aborts after the error.
  const refusal = 'data: {"type":"error","error":{"type":"rate_limit_error","message":"slow down"}}\n\n';
  const { ends, spent, store } = await hungUpOnRoute(t, refusal, '');
  assert.equal(ends.length, 1, JSON.stringify(ends));
  assert.deepEqual([ends[0].end, ends[0].label], ['nothing', 'refused'], JSON.stringify(ends[0]));
  assert.equal(spent, 0, "the provider's refusal costs nothing");
  assert.equal(await later(store), 0, 'read again at nothing');
});

/** The refusal above as an event may carry it: its data on two `data:` lines, which the format joins with a line feed
 *  (the JSON reads whole only once they are), each line `end`ed as given. */
const twoLines = (end) => `data: {"type":"error",${end}data: "error":{"type":"rate_limit_error","message":"slow down"}}${end}${end}`;
/** A refusal its client read and hung up on, the provider's stream still open: booked as r2's single-line one is. */
async function refusedOnce(t, pieces, label) {
  const { ends, spent, store } = await hungUpOnRoute(t, pieces, '');
  assert.equal(ends.length, 1, `${label}: ${JSON.stringify(ends)}`);
  assert.deepEqual([ends[0].end, ends[0].label], ['nothing', 'refused'], `${label}: ${JSON.stringify(ends[0])}`);
  assert.equal(spent, 0, `${label}: the provider's refusal costs nothing`);
  assert.equal(await later(store), 0, `${label}: read again at nothing`);
}

test("a provider's refusal whose data comes on two `data:` lines of one event, read by its client before it hangs up, is the provider's refusal: booked at $0, never as a stop", async (t) => {
  await refusedOnce(t, twoLines('\n'), 'two data lines');
});

test("the two-line refusal split between network chunks part way through a line is read as one event: booked at $0", async (t) => {
  const event = twoLines('\n');
  const at = event.indexOf('rate_limit');
  await refusedOnce(t, [event.slice(0, at), event.slice(at)], 'two chunks');
});

test("the two-line refusal with CRLF or bare CR line ends, a CRLF split between chunks too, is read as one event: booked at $0", async (t) => {
  const crlf = twoLines('\r\n');
  const cut = crlf.indexOf('\r\ndata:') + 1;
  for (const [label, pieces] of [['CRLF', crlf], ['CRLF split between chunks', [crlf.slice(0, cut), crlf.slice(cut)]], ['bare CR', twoLines('\r')]]) await refusedOnce(t, pieces, label);
});

test("the two-line refusal split across both its lines and three network chunks at once is read as one event: booked at $0", async (t) => {
  // Chunk 1 ends part way through the first data line; chunk 2 holds its rest and half the second; chunk 3 the rest of
  // that and the blank line.
  const event = twoLines('\n');
  const first = event.indexOf('"error",');
  const second = event.indexOf('rate_limit');
  assert.ok(first > 0 && second > event.indexOf('\ndata: "error"') && event.indexOf('\n\n') > second, 'each chunk boundary sits inside its line');
  await refusedOnce(t, [event.slice(0, first + 4), event.slice(first + 4, second), event.slice(second)], 'three chunks');
});

test("a booked request's record keeps the host its gateway says served it, so a reader can say whose money it drew; one that names none keeps none", async (t) => {
  const answered = (headers) => async () => new Response('data: {"done":true,"usage":{"in":7,"out":2}}\n\n', { status: 200, headers: { 'content-type': 'text/event-stream', ...headers } });
  for (const [headers, served] of [[{ 'x-litellm-model-api-base': 'https://acme-east.openai.azure.com/openai' }, 'acme-east.openai.azure.com'], [{ 'x-litellm-model-api-base': 'https://api.openai.com/v1' }, 'api.openai.com'], [{}, undefined]]) {
    const { store } = await booked(t, answered(headers));
    const turns = (await store.read('chat:b')).filter((r) => r.kind === RUNNER_RECORDS.turn).map((r) => r.data);
    assert.equal(turns.length, 1);
    assert.equal(turns[0].servedHost, served, String(served));
    assert.equal('servedHost' in turns[0], served !== undefined, 'none named: no key');
  }
});

test("a price that is not a number (NaN, a usage it could not sum) books the request at an unknown cost, and says so, never NaN", async (t) => {
  const reports = [];
  const said = [];
  let done;
  const settled = new Promise((resolve) => (done = resolve));
  const hooks = { beforeRequest: async () => ({}), afterRequest: async (usage) => { reports.push(usage); done(); } };
  const answer = async () => new Response('{"usage":{"in":7,"out":2}}', { status: 200, headers: { 'content-type': 'application/json' } });
  const p = await startModelProxy({ policy, model: 'session-model', origin: 'https://provider.invalid', credential: () => 'provider-secret', hooks, price: () => Number.NaN, log: (message) => said.push(message), fetch: answer }, KEY);
  t.after(() => p.close());
  const { hostname, port } = new URL(p.url);
  await new Promise((resolve) => {
    const req = request({ host: hostname, port, method: 'POST', path: '/v1/test', headers: { 'content-type': 'application/json', authorization: `Bearer ${KEY}` } }, (res) => { res.resume(); res.on('end', resolve); });
    req.end('{}');
  });
  await settled;
  assert.equal(reports.length, 1);
  assert.equal(reports[0].usd, null, `booked at an unknown cost: ${JSON.stringify(reports[0])}`);
  assert.deepEqual([reports[0].input, reports[0].output], [7, 2], 'its usage kept');
  assert.ok(said.some((line) => /the price is not a number; the request is booked at an unknown cost/.test(line)), said.join('\n'));
});
