import assert from 'node:assert/strict';
import { test } from 'node:test';
import { CACHE_WARM_MS, CONVERSATION_HEADER, startModelProxy } from '@parcha/agentrun-kernel/host';
import { Ledger } from '../dist/kernel/cap/ledger.js';
import { pricingOf, readInputPrice, requestPrice } from '../dist/kernel/cap/price.js';

const ORIGIN = 'https://provider.invalid';
const KEY = 'fixture-session';
const REPLY = '{"usage":true}';
const RATES = { input: 1_000, output: 2_000, cacheRead: 250 };
const USAGE = { input: 6, output: 2, cacheRead: 2 };
const PRICE = 0.0105;
const EPOCH = 1_780_000_000_000;
const bodyOf = (input, conversation) => ({ model: 'model', input, ...(conversation === undefined ? {} : { conversation }) });
const bytesOf = (body) => Buffer.byteLength(JSON.stringify(body));

async function measuredProxy(t, { counts, local, fee = () => 0, probe = false } = {}) {
  const ledger = new Ledger(0);
  const events = [];
  let now = 1_000;
  let id = 0;
  let admission;
  let booking;
  let settled;
  let held;
  const policy = {
    id: 'measurement',
    routes: [{ method: 'POST', path: '/v1/messages' }],
    keyOf: (headers) => String(headers.authorization ?? '').replace(/^Bearer /, ''),
    authHeaders: (credential) => ({ authorization: `Bearer ${credential}` }),
    apply: (body) => body,
    modelOf: (body) => body.model,
    conversationOf: (body) => { events.push(['conversation', body.conversation]); return body.conversation; },
    serverInputOverhead: () => { events.push(['overhead']); return 0; },
    effortOf: () => { events.push(['effort']); return 'medium'; },
    outputAsked: () => { events.push(['asked']); return 8; },
    outputLeast: () => { events.push(['least']); return 2; },
    reasoningHidden: () => { events.push(['hidden']); return 4; },
    feeMaxUsd: (body) => { events.push(['fee']); return fee(body); },
    answers: () => {
      events.push(['answers']);
      if (probe) queueMicrotask(() => events.push(['microtask']));
      return true;
    },
    ...(counts === undefined ? {} : { countInput: {
      origin: ORIGIN,
      path: '/v1/count',
      headers: ({ authorization }) => ({ authorization }),
      body: ({ input }) => ({ input }),
      tokensOf: ({ tokens }) => tokens,
    } }),
    ...(local === undefined ? {} : { countInputLocally: () => { events.push(['local']); return local; } }),
    inputAfter: (earlier) => { events.push(['earlier', earlier.inputTokens]); return 18; },
    inputAfterParts: () => ({ fromEarlier: 18 }),
    againOf: () => { events.push(['again']); return 3; },
    cachedAfter: (earlier) => { events.push(['cached', earlier.cacheRead]); return 100; },
    addNote: (body) => body,
    usageOf: () => USAGE,
  };
  const proxy = await startModelProxy({
    policy, model: 'model', origin: ORIGIN,
    credential: () => { events.push(['credential']); return 'fixture-upstream'; },
    now: () => now,
    price: (_, usage) => readInputPrice(RATES, usage, usage.output),
    hooks: {
      note: (_, bounds) => { events.push(['note', bounds]); return undefined; },
      beforeRequest: ({ signal, ...request }) => {
        admission = request;
        const ticket = `hold:${++id}`;
        const { inputTokensMax, feeUsd, inputTokensCached, outputTokensAsked } = request;
        held = inputTokensMax === undefined ? null : requestPrice(pricingOf(RATES), inputTokensMax, feeUsd, inputTokensCached)(outputTokensAsked);
        ledger.hold(ticket, { usd: held });
        events.push(['hold', ticket, held, signal.aborted]);
        return ticket;
      },
      afterRequest: (usage, ticket, ended) => {
        events.push(['after', ticket, usage, ended]);
        const booked = ledger.settle(ticket, ended);
        booking = { held, booked, stillHeld: ledger.holds(ticket), reserved: ledger.held() };
        events.push(['settled', ticket, booking]);
        settled.resolve();
      },
    },
    fetch: async (url, init) => {
      const path = new URL(url).pathname;
      const headers = new Headers(init.headers);
      events.push(['fetch', path, init.method, init.body, headers.get('authorization'), headers.get(CONVERSATION_HEADER)]);
      if (path === '/v1/count') {
        const count = counts.shift();
        return count === undefined ? new Response('{}', { status: 502 }) : Response.json({ tokens: count });
      }
      return new Response(REPLY, { headers: { 'content-type': 'application/json' } });
    },
  }, KEY);
  t.after(() => proxy.close());

  return {
    clock: (time) => { now = time; },
    async send(body) {
      events.length = 0;
      settled = Promise.withResolvers();
      const sent = JSON.stringify(body);
      const response = await fetch(new URL('/v1/messages', proxy.url), {
        method: 'POST',
        headers: { authorization: `Bearer ${KEY}`, 'content-type': 'application/json', ...(body.conversation ? { [CONVERSATION_HEADER]: body.conversation } : {}) },
        body: sent,
      });
      assert.equal(response.status, 200);
      assert.equal(await response.text(), REPLY);
      await settled.promise;
      assert.deepEqual(events.filter(([event, path]) => event === 'fetch' && path !== '/v1/count'), [
        ['fetch', '/v1/messages', 'POST', sent, 'Bearer fixture-upstream', null],
      ]);
      return { admission, booking, events: [...events] };
    },
  };
}

function assertBooking({ booking }, hold) {
  assert.deepEqual(booking, { held: hold, booked: { usd: PRICE, rule: 'answered' }, stillHeld: false, reserved: 0 });
}

test('a high provider count keeps the byte bound and bars local and earlier counts', { timeout: 8_000 }, async (t) => {
  const p = await measuredProxy(t, { counts: [1_000, 1_000, undefined], local: 12 });
  await p.send(bodyOf('first', 'seed'));
  p.clock(1_000 + CACHE_WARM_MS);
  const body = bodyOf('second', 'seed');
  const high = await p.send(body);
  assert.equal(high.admission.inputTokensMax, bytesOf(body), 'a higher provider count never raises or removes the byte bound');
  assert.deepEqual(high.events.filter(([event]) => event === 'local' || event === 'earlier'), [], 'a valid high count bars both fallback readers');
  assert.deepEqual(high.events.filter(([event, path]) => event === 'fetch' && path === '/v1/count'), [
    ['fetch', '/v1/count', 'POST', '{"input":"second"}', 'Bearer fixture-upstream', null],
  ]);
  assertBooking(high, (bytesOf(body) * RATES.input + 8 * RATES.output) / 1e6);
  p.clock(1_000 + 2 * CACHE_WARM_MS);
  const fallback = await p.send(bodyOf('third', 'seed'));
  assert.equal(fallback.admission.inputTokensMax, 12, 'a failed provider count lets the lower local count win');
  assert.deepEqual(fallback.events.filter(([event]) => event === 'local' || event === 'earlier'), [['local'], ['earlier', 8]]);
  assertBooking(fallback, (12 * RATES.input + 8 * RATES.output) / 1e6);
});

test('a fee with no bound stays unmeasured at admission', { timeout: 8_000 }, async (t) => {
  const p = await measuredProxy(t, { fee: ({ input }) => input === 'unknown fee' ? undefined : 0, local: 12 });
  const unknown = await p.send(bodyOf('unknown fee'));
  assert.equal(unknown.admission.inputTokensMax, undefined, 'the input bound stays unknown when the fee has no ceiling');
  assert.equal(unknown.admission.feeUsd, undefined);
  assert.equal(unknown.events.some(([event]) => event === 'local'), false);
  assertBooking(unknown, null);
  p.clock(1_000 + CACHE_WARM_MS);
  const zero = await p.send(bodyOf('zero fee'));
  assert.equal(zero.admission.inputTokensMax, 12, 'a valid zero fee keeps the measured request');
  assert.equal(zero.admission.feeUsd, undefined);
  assertBooking(zero, (12 * RATES.input + 8 * RATES.output) / 1e6);
});

test('cache bounds use the earlier bill for the same conversation and the two clocks', { timeout: 8_000 }, async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: EPOCH });
  const p = await measuredProxy(t);
  await p.send(bodyOf('first', 'other'));
  const different = bodyOf('second', 'new');
  const isolated = await p.send(different);
  assert.equal(isolated.admission.inputTokensMax, bytesOf(different), 'the previous bill belongs to a different conversation');
  assert.equal(isolated.admission.inputTokensCached, undefined);
  assertBooking(isolated, (bytesOf(different) * RATES.input + 8 * RATES.output) / 1e6);

  for (const age of [-1, 0, CACHE_WARM_MS - 1, CACHE_WARM_MS]) {
    const conversation = `room-${age}`;
    p.clock(1_000);
    await p.send(bodyOf('first', conversation));
    p.clock(1_000 + age);
    const compared = await p.send(bodyOf('second', conversation));
    const warm = age >= 0 && age < CACHE_WARM_MS;
    assert.equal(compared.admission.inputTokensMax, 18);
    assert.equal(compared.admission.inputTokensCached, warm ? 18 : undefined, `the cache is clipped to the bound only at a warm age (${age})`);
    assert.equal(compared.admission.inputTokensCachedUntil, warm ? EPOCH + CACHE_WARM_MS - age : undefined, `the cache deadline uses the epoch clock at age ${age}`);
    assertBooking(compared, (18 * (warm ? RATES.cacheRead : RATES.input) + 8 * RATES.output) / 1e6);
  }
});

test('an uncounted request reaches admission in the same microtask as the answers policy', { timeout: 8_000 }, async (t) => {
  const p = await measuredProxy(t, { probe: true });
  const { events } = await p.send(bodyOf('uncounted'));
  assert.deepEqual(events.map(([event]) => event), [
    'overhead', 'effort', 'asked', 'least', 'hidden', 'fee', 'credential', 'answers', 'conversation', 'again', 'note', 'hold',
    'microtask', 'fetch', 'after', 'settled',
  ], 'admission takes its hold before the microtask queued by the answers policy');
});
