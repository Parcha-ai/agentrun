// A filtered answer's provider can keep writing after its client goes. The proxy still reads its usage and books it.
// These tests keep the upstream tail and booking separate so they can observe when close() lets each one go.
import assert from 'node:assert/strict';
import { channel } from 'node:diagnostics_channel';
import { request } from 'node:http';
import { test } from 'node:test';
import { startModelProxy } from '@parcha/agentrun-kernel/host';

const PATH = '/v1/finish';
const SESSION_KEY = 'finish-test-session';
const FILTER = 'data: {"kind":"filter-stop"}\n\n';
const USAGE = 'data: {"kind":"final-usage"}\n\n';
const TOKENS = { input: 7, output: 2, cacheRead: 1 };
const PRICE = 0.006;
const TICKET = { id: 'finish-test-ticket' };

async function filteredStream(t, { closeInFilter = false } = {}) {
  const seenFilter = Promise.withResolvers();
  const seenResponseClose = Promise.withResolvers();
  const seenClientBytes = Promise.withResolvers();
  const bookingStarted = Promise.withResolvers();
  const releaseBooking = Promise.withResolvers();
  const encode = (text) => new TextEncoder().encode(text);
  const bookings = [];
  let upstream;
  let clientBytes = '';
  let filters = 0;
  let aborts = 0;
  let closing;
  let closed = false;

  // Observe the proxy's socket close rather than the client's destroy(), which returns before that event.
  const serverRequests = channel('http.server.request.start');
  const observe = ({ request, response }) => {
    if (request.url === PATH && request.method === 'POST') {
      response.once('close', seenResponseClose.resolve);
    }
  };
  serverRequests.subscribe(observe);
  t.after(() => serverRequests.unsubscribe(observe));

  const proxy = await startModelProxy({
    policy: {
      id: 'finish-trace',
      routes: [{ method: 'POST', path: PATH }],
      keyOf: (headers) => String(headers.authorization ?? '').replace(/^Bearer /, ''),
      authHeaders: () => ({}),
      apply: (body) => body,
      modelOf: (body) => body.model,
      filtered: (text) => text.includes('"filter-stop"'),
      usageOf: (text) => text.includes('"final-usage"') ? TOKENS : undefined,
    },
    model: 'test-model',
    origin: 'https://provider.invalid',
    credential: () => 'test-provider',
    price: () => PRICE,
    hooks: {
      beforeRequest: async () => TICKET,
      afterRequest: async (usage, ticket, ended) => {
        bookings.push({ usage, ticket, ended });
        bookingStarted.resolve();
        await releaseBooking.promise;
      },
    },
    onFiltered: () => {
      filters += 1;
      if (closeInFilter) close();
      seenFilter.resolve();
    },
    fetch: async (_url, { signal }) => new Response(new ReadableStream({
      start(controller) {
        upstream = controller;
        signal.addEventListener('abort', () => {
          aborts += 1;
          controller.error(signal.reason);
        }, { once: true });
        controller.enqueue(encode(FILTER));
      },
    }), { headers: { 'content-type': 'text/event-stream' } }),
  }, SESSION_KEY);

  function close() {
    return closing ??= proxy.close().then(() => { closed = true; });
  }
  const client = request(new URL(PATH, proxy.url), {
    method: 'POST',
    headers: { authorization: `Bearer ${SESSION_KEY}`, 'content-type': 'application/json' },
  });
  client.on('error', () => {});
  client.on('response', (response) => {
    response.on('error', () => {});
    response.on('data', (bytes) => {
      clientBytes += bytes.toString();
      if (clientBytes.includes(FILTER)) seenClientBytes.resolve();
    });
  });
  t.after(async () => {
    client.destroy();
    // Let a stalled fixture finish even if an assertion fails before it releases either gate.
    try { upstream?.close(); } catch {}
    releaseBooking.resolve();
    await close();
  });
  client.end(JSON.stringify({ model: 'test-model', input: 'fixture' }));

  return {
    close,
    seenFilter: seenFilter.promise,
    bookingStarted: bookingStarted.promise,
    releaseBooking: releaseBooking.resolve,
    disconnect: async () => {
      await seenClientBytes.promise;
      client.destroy();
      await seenResponseClose.promise;
    },
    finishUpstream: () => {
      upstream.enqueue(encode(USAGE));
      upstream.close();
    },
    trace: () => ({ clientBytes, filters, aborts, closed, bookings }),
  };
}

test('a filtered answer reads usage after disconnect and close waits for its booking', { timeout: 10_000 }, async (t) => {
  const f = await filteredStream(t);
  await f.seenFilter;
  await f.disconnect();
  assert.equal(f.trace().aborts, 0, 'client close leaves the filtered upstream running');
  f.finishUpstream();
  await f.bookingStarted;

  const closing = f.close();
  await new Promise(setImmediate);
  assert.equal(f.trace().closed, false, 'close waits even after the upstream read has ended');
  f.releaseBooking();
  await closing;
  assert.deepEqual(f.trace(), {
    clientBytes: FILTER,
    filters: 1,
    aborts: 0,
    closed: true,
    bookings: [{ usage: { ...TOKENS, usd: PRICE, estimated: true }, ticket: TICKET, ended: { end: 'answered', usd: PRICE, label: 'filtered' } }],
  });
});

test('close called from the filter callback finds the registered drain', { timeout: 10_000 }, async (t) => {
  const f = await filteredStream(t, { closeInFilter: true });
  await f.seenFilter;
  assert.equal(f.trace().aborts, 0, 'the callback can close the proxy without aborting the filtered read');
  f.finishUpstream();
  await f.bookingStarted;
  f.releaseBooking();
  await f.close();
  assert.equal(f.trace().filters, 1);
  assert.deepEqual(f.trace().bookings.map(({ ended }) => ended), [{ end: 'answered', usd: PRICE, label: 'filtered' }]);
});

test('a filtered disconnect with no usage by the five-second drain deadline is booked stopped', { timeout: 10_000 }, async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = await filteredStream(t);
  await f.seenFilter;
  await f.disconnect();
  const closing = f.close();

  t.mock.timers.tick(4_999);
  await new Promise(setImmediate);
  assert.equal(f.trace().aborts, 0, 'the filtered read has its full drain window');
  assert.deepEqual(f.trace().bookings, []);
  t.mock.timers.tick(1);
  await new Promise(setImmediate);
  assert.equal(f.trace().aborts, 1, 'the still-open read is aborted at the drain deadline');
  await f.bookingStarted;

  // The provider supplied no final usage. This pins the existing stopped classification and its streamed bytes.
  assert.deepEqual(f.trace().bookings, [{
    usage: { input: 0, output: 0, cacheRead: 0, usd: null, estimated: true, stoppedAfterBytes: 30 },
    ticket: TICKET,
    ended: { end: 'stopped', streamedTokens: 30, writtenTokens: 8 },
  }]);
  f.releaseBooking();
  await closing;
});
