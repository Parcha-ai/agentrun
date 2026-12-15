import assert from 'node:assert/strict';
import { once } from 'node:events';
import { request } from 'node:http';
import { test } from 'node:test';
import { modelPortFor, RUNNER_RECORDS, sessionSpendOf } from '@parcha/agentrun-kernel';
import { startModelProxy } from '@parcha/agentrun-kernel/host';
import { memorySessionStore } from '@parcha/agentrun-kernel/testing';
import { beforeRequestOf } from '../dist/kernel/cap/index.js';

const NOW = 1_780_000_000_000;
const RATE = 1_000;
const MODEL = { id: 'note-model', api: 'openai-completions', price: { input: RATE, output: RATE }, outputCeiling: 100 };
const KEY = 'fixture-session';
const NOTE = 'Finish the current answer. '.repeat(8).trim();
const CLIENT = { model: MODEL.id, max_tokens: 99, messages: [{ role: 'user', text: 'Écris une réponse.' }] };
const REPLY = '{"usage":true}';
const PRICE = 0.009;
const HEADERS = { authorization: `Bearer ${KEY}`, 'content-type': 'application/json' };
const notedBody = (body, text) => ({ ...body, messages: [...body.messages, { role: 'note', text }] });
const bytes = (body) => Buffer.byteLength(JSON.stringify(body));
const capFor = (bound, output) => (bound + output) * RATE / 1e6;
const usd = (amount) => Math.round(amount * 1e6) / 1e6;

async function handoff(t, {
  cap = 1, placement, returnThrows = false, offer = true, limiter = true, gate, contradictDrop = false, omitLimit = false,
} = {}) {
  const writer = await memorySessionStore().open('proxy-note');
  const before = beforeRequestOf({ capUsd: () => cap, modelOf: () => MODEL, now: () => NOW });
  const booking = await modelPortFor(writer, { key: 'proxy-note', beforeRequest: before, now: () => NOW });
  const events = [];
  const admissions = [];
  const heldTickets = [];
  const settlements = [];
  const provider = [];
  const earlier = [];
  const limited = [];
  const hasTicket = Promise.withResolvers();
  const hasSettlement = Promise.withResolvers();
  let offered = false;
  let carrying;
  let told = false;
  let placements = 0;
  let settled;
  const proxy = await startModelProxy({
    model: MODEL.id, origin: 'https://provider.invalid', credential: () => 'fixture-provider', now: () => NOW,
    price: () => PRICE,
    policy: {
      id: 'fixture',
      routes: [{ method: 'POST', path: '/v1/messages' }],
      keyOf: (headers) => String(headers.authorization ?? '').replace(/^Bearer /, ''),
      authHeaders: (credential) => ({ authorization: `Bearer ${credential}` }),
      apply: (body) => body,
      outputAsked: (body) => body.max_tokens,
      outputLeast: () => 2,
      usageOf: () => ({ input: 7, output: 2, cacheRead: 0 }),
      inputAfter: (previous) => { earlier.push(previous); return undefined; },
      addNote: (body, text) => {
        events.push(['place', text]);
        const next = notedBody(body, text);
        if (++placements === 1) {
          if (placement === 'throw') throw new Error('fixture cannot place note');
          if (placement === 'serialize') next.cycle = next;
          if (placement === 'measure') next.measureFails = true;
        }
        return next;
      },
      serverInputOverhead: (body) => body.measureFails ? undefined : 0,
      ...(limiter ? { limitOutput: (body, limit) => {
        limited.push({ body, limit });
        return { ...body, max_tokens: limit };
      } } : {}),
    },
    hooks: {
      note: (_, bounds) => {
        if (!offer || offered || carrying || told) return undefined;
        offered = true;
        events.push(['take', NOTE, bounds]);
        return NOTE;
      },
      noteReturned: (note) => {
        events.push(['return', note]);
        offered = false;
        if (returnThrows) throw new Error('fixture failed after returning the note');
      },
      beforeRequest: async (req) => {
        admissions.push(req);
        const { signal: _signal, ...fields } = req;
        events.push(['admit', fields]);
        const took = req.noted === true && offered;
        try {
          const ticket = await booking.models.beforeRequest(req);
          // The host owns anything handed to admission. A dropped note is available for the next request.
          if (took) {
            offered = false;
            if (ticket && !ticket.noteDropped) carrying = ticket;
          }
          const outgoing = contradictDrop ? { ...ticket, noteDropped: true }
            : omitLimit ? { ...ticket, outputTokensMax: undefined }
            : ticket;
          heldTickets.push(outgoing);
          events.push(['ticket', outgoing.turn, outgoing.noteDropped ?? false, outgoing.outputTokensMax, booking.heldUsd()]);
          hasTicket.resolve({ signal: req.signal, ticket: outgoing });
          if (gate) await gate.promise;
          return outgoing;
        } catch (error) {
          if (took) offered = false;
          events.push(['refused']);
          throw error;
        }
      },
      afterRequest: async (usage, ticket, ended) => {
        if (carrying === ticket) {
          carrying = undefined;
          told = ended.end === 'answered' && ended.label !== 'error';
        }
        const heldBefore = booking.heldUsd();
        await booking.models.afterRequest(usage, ticket, ended);
        const settlement = { usage, ticket, ended, heldBefore, heldAfter: booking.heldUsd() };
        settlements.push(settlement);
        events.push(['settle', ticket.turn, ended, usage.usd, heldBefore, settlement.heldAfter]);
        hasSettlement.resolve(settlement);
        settled?.resolve(settlement);
      },
    },
    fetch: async (_url, init) => {
      provider.push(init.body);
      events.push(['fetch', init.body]);
      return new Response(REPLY, { headers: { 'content-type': 'application/json' } });
    },
  }, KEY);
  t.after(async () => { gate?.resolve(); await proxy.close(); });
  const url = new URL('/v1/messages', proxy.url);
  return {
    admissions, heldTickets, settlements, events, provider, earlier, limited, url,
    hasTicket: hasTicket.promise, hasSettlement: hasSettlement.promise,
    changeCap: (next) => { cap = next; },
    records: () => writer.read(),
    async send(body = CLIENT) {
      settled = Promise.withResolvers();
      const response = await fetch(url, { method: 'POST', headers: HEADERS, body: JSON.stringify(body) });
      const text = await response.text();
      if (response.ok) await settled.promise;
      await new Promise(setImmediate);
      return { status: response.status, text };
    },
  };
}

const returns = (p) => p.events.filter(([event]) => event === 'return');
async function amounts(p) {
  const records = await p.records();
  const sent = records.filter(({ kind }) => kind === RUNNER_RECORDS.request).map(({ data }) => [data.turn, data.inputTokensMax, usd(data.heldUsd)]);
  const booked = records.filter(({ kind }) => kind === RUNNER_RECORDS.turn).map(({ data }) => [data.turn, data.bookedUsd, data.rule]);
  const { held, answered } = sessionSpendOf(records);
  const reserve = [...held].filter(([turn]) => !answered.has(turn));
  return { sent, booked, reserve };
}

for (const [placement, returnThrows] of [['throw', false], ['serialize', false], ['measure', true]]) {
  test(`a ${placement} failure gives the note back before plain admission${returnThrows ? ' even if the return hook throws' : ''}`, { timeout: 8_000 }, async (t) => {
    const p = await handoff(t, { placement, returnThrows });
    assert.deepEqual(await p.send(), { status: 200, text: REPLY });
    assert.deepEqual(p.events.slice(0, 4).map(([type]) => type), ['take', 'place', 'return', 'admit'], 'the failed placement returns before plain admission');
    assert.deepEqual(returns(p), [['return', NOTE]], 'the failed placement returns exactly once');
    assert.deepEqual(p.provider, [JSON.stringify(CLIENT)], 'the first request sends the original bytes');
    assert.equal(p.admissions[0].noted, undefined);
    assert.deepEqual(await p.send(), { status: 200, text: REPLY });
    assert.deepEqual(returns(p), [['return', NOTE]], 'no second return after the next request takes the note');
    assert.equal(p.provider[1], JSON.stringify(notedBody(CLIENT, NOTE)), 'the very next request can take and send it');
    assert.deepEqual(await amounts(p), {
      sent: [[1, bytes(CLIENT), capFor(bytes(CLIENT), 99)], [2, bytes(notedBody(CLIENT, NOTE)), capFor(bytes(notedBody(CLIENT, NOTE)), 99)]],
      booked: [[1, PRICE, 'answered'], [2, PRICE, 'answered']], reserve: [],
    });
  });
}

test('a dropped note restores the body before limiting and keeps only the selected bill', { timeout: 8_000 }, async (t) => {
  const plainBound = bytes(CLIENT);
  const p = await handoff(t, { cap: capFor(plainBound, 7) + 0.0002 });
  const dropped = await p.send();
  assert.equal(p.heldTickets[0].noteDropped, true);
  assert.deepEqual(p.limited, [{ body: CLIENT, limit: 7 }], 'the limiter receives the restored plain object');
  assert.deepEqual(dropped, { status: 200, text: REPLY });
  assert.deepEqual(p.provider, [JSON.stringify({ ...CLIENT, max_tokens: 7 })], 'the sent bytes carry the limit and no note');
  assert.deepEqual(returns(p), [], 'a dropped note belongs to admission, with no proxy return');
  assert.deepEqual(await amounts(p), { sent: [[1, plainBound, capFor(plainBound, 7)]], booked: [[1, PRICE, 'answered']], reserve: [] });

  p.changeCap(1);
  assert.deepEqual(await p.send(), { status: 200, text: REPLY });
  assert.deepEqual(p.earlier[0].body, CLIENT, 'the dropped note left only the plain billed body');
  assert.equal(Object.hasOwn(p.earlier[0], 'clientBody'), false, 'the dropped bill has no separate client body');
  assert.deepEqual(await p.send(), { status: 200, text: REPLY });
  assert.deepEqual(p.earlier[1].body, notedBody(CLIENT, NOTE), 'the sent note remains in the billed body');
  assert.deepEqual(p.earlier[1].clientBody, CLIENT, 'a sent note keeps the separate original client body for the cache comparison');
  assert.deepEqual(p.provider.slice(1), [JSON.stringify(notedBody(CLIENT, NOTE)), JSON.stringify(CLIENT)]);
  assert.deepEqual(returns(p), [], 'the proxy returns nothing after either admission');
  const fullBound = bytes(notedBody(CLIENT, NOTE));
  assert.deepEqual(await amounts(p), {
    sent: [[1, plainBound, capFor(plainBound, 7)], [2, fullBound, capFor(fullBound, 99)], [3, plainBound, capFor(plainBound, 99)]],
    booked: [[1, PRICE, 'answered'], [2, PRICE, 'answered'], [3, PRICE, 'answered']], reserve: [],
  });
});

test('a plain-only ticket without a limit sends the exact saved bytes', { timeout: 8_000 }, async (t) => {
  const bound = bytes(CLIENT);
  const hold = capFor(bound, 99);
  // A host may return a drop ticket without a limit. That path forwards the saved bytes without serializing again.
  const p = await handoff(t, { cap: hold + 0.0002, omitLimit: true });
  assert.deepEqual(await p.send(), { status: 200, text: REPLY });
  assert.equal(p.heldTickets[0].noteDropped, true);
  assert.deepEqual(p.limited, [], 'the output limiter never ran');
  assert.deepEqual(p.provider, [JSON.stringify(CLIENT)], 'a plain-only ticket sends the saved serialization');
  assert.deepEqual(returns(p), [], 'the dropped note gives no proxy return');
  assert.deepEqual(await amounts(p), { sent: [[1, bound, hold]], booked: [[1, PRICE, 'answered']], reserve: [] });
});

test('a cap refusal leaves the note to admission and creates no hold or upstream request', { timeout: 8_000 }, async (t) => {
  const p = await handoff(t, { cap: 0.001 });
  const refused = await p.send();
  assert.equal(refused.status, 400);
  assert.equal(JSON.parse(refused.text).error.code, 'spend_cap_reached');
  assert.deepEqual(p.events.map(([type]) => type), ['take', 'place', 'admit', 'refused'], 'the refusal owns the offer and the proxy does not return it');
  assert.deepEqual(await amounts(p), { sent: [], booked: [], reserve: [] });
  p.changeCap(1);
  assert.deepEqual(await p.send(), { status: 200, text: REPLY });
  assert.deepEqual(p.provider, [JSON.stringify(notedBody(CLIENT, NOTE))]);
  assert.deepEqual(returns(p), [], 'no proxy return after admission refusal or success');
  const bound = bytes(notedBody(CLIENT, NOTE));
  assert.deepEqual(await amounts(p), { sent: [[1, bound, capFor(bound, 99)]], booked: [[1, PRICE, 'answered']], reserve: [] });
});

async function assertReleased(p, ticket, hold, bound) {
  // Let the proxy's request wrapper finish so any extra return reaches the assertions below.
  await new Promise(setImmediate);
  assert.equal(p.settlements.length, 1, 'the admitted request settles once');
  const [one] = p.settlements;
  assert.equal(one.ticket, ticket, 'release uses the original ticket object');
  assert.deepEqual(one.ended, { end: 'nothing', label: 'never_left' });
  assert.deepEqual(one.usage, { input: 0, output: 0, cacheRead: 0, usd: 0 });
  assert.deepEqual([usd(one.heldBefore), one.heldAfter], [hold, 0], 'the hold is removed by release');
  assert.deepEqual(p.provider, [], 'an admitted request that never left must not reach the provider');
  assert.deepEqual(returns(p), [], 'no proxy return after admission has taken the note');
  assert.deepEqual(await amounts(p), { sent: [[1, bound, hold]], booked: [[1, 0, 'nothing:never_left']], reserve: [] });
}

test('a note ticket returned after the client leaves is released once at zero', { timeout: 8_000 }, async (t) => {
  const gate = Promise.withResolvers();
  const p = await handoff(t, { gate });
  const client = request(p.url, { method: 'POST', headers: HEADERS });
  client.on('error', () => {});
  client.end(JSON.stringify(CLIENT));
  const bound = bytes(notedBody(CLIENT, NOTE));
  const hold = capFor(bound, 99);
  const { signal, ticket } = await p.hasTicket;
  try {
    assert.deepEqual((await amounts(p)).sent, [[1, bound, hold]], 'the hold is durable before disconnect');
    assert.deepEqual(p.provider, []);
    const gone = once(signal, 'abort');
    client.destroy();
    await gone;
  } finally {
    client.destroy();
    gate.resolve();
  }
  assert.ok(await Promise.race([p.hasSettlement, new Promise((resolve) => setImmediate(resolve))]), 'the late ticket settles after the gate opens');
  await assertReleased(p, ticket, hold, bound);
});

for (const [name, options, bound, output] of [
  ['a drop without a saved plain body', { offer: false, contradictDrop: true }, bytes(CLIENT), 99],
  ['a cap limit the policy cannot write', { limiter: false, cap: capFor(bytes(notedBody(CLIENT, NOTE)), 7) + 0.0002 }, bytes(notedBody(CLIENT, NOTE)), 7],
]) {
  test(`${name} releases the admitted ticket at zero`, { timeout: 8_000 }, async (t) => {
    const p = await handoff(t, options);
    assert.equal((await p.send()).status, 500);
    const { ticket } = await p.hasTicket;
    await p.hasSettlement;
    await assertReleased(p, ticket, capFor(bound, output), bound);
  });
}
