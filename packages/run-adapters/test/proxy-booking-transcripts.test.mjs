import assert from 'node:assert/strict';
import { channel } from 'node:diagnostics_channel';
import { request } from 'node:http';
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import { test } from 'node:test';
import { startModelProxy } from '../dist/host/proxy.js';
import { Ledger } from '../dist/kernel/cap/ledger.js';
const event = (x) => `data: ${JSON.stringify(x)}\n\n`;
const FILTER = event({ kind: 'filter-stop' });
const USAGE = event({ usage: [7, 2, 1] });
const OUTPUT = event({ choices: [{ delta: { content: 'hello' } }] });
const REFUSAL = event({ error: { type: 'rate_limit_error', message: 'wait' } });
const CUT = event({ kind: 'cut' });
const TOKENS = { input: 7, output: 2, cacheRead: 1 };
const HOLD = { usd: 0.25, stoppedPrice: (n, input) => (n + (input?.input ?? 0)) * 0.0001 };
const KEY = 'fixture-session';
const PRICE = 0.006;
const ready = () => new Promise(setImmediate);
const buffered = (x) => Buffer.from(x);

const cases = [
  'normal', 'sse', 'free', 'cancel-admission', 'late-hold', 'abort-before-headers', 'client-abort', 'clean-abort',
  'provider-error-first', 'filter-drain', 'filter-reentrant', 'filter-log-reentrant', 'filter-deadline', 'filter-side',
  'model-cut', 'cap-limited', 'connect', 'reset', 'gateway', 'route-error', 'http-body-cut',
  'body-cut', 'stall-before', 'stall-after', 'booking-error', 'turn-hook-error',
];
const closeKinds = new Set(['client-abort', 'clean-abort', 'provider-error-first', 'filter-drain', 'filter-deadline']);
const filtered = new Set(['filter-drain', 'filter-deadline', 'filter-reentrant', 'filter-log-reentrant', 'filter-side']);
const stalled = new Set(['stall-before', 'stall-after']);

// To capture a baseline on a built tree, run UPDATE_PROXY_BOOKING_TRACE=1 node --test test/proxy-booking-transcripts.test.mjs.
const fixture = new URL('./fixtures/proxy-booking-transcripts.jsonl', import.meta.url);
const capture = process.env.UPDATE_PROXY_BOOKING_TRACE === '1';
const expected = new Map();
if (capture) writeFileSync(fixture, '');
else {
  for (const line of readFileSync(fixture, 'utf8').trimEnd().split('\n')) expected.set(JSON.parse(line).kind, line);
  assert.equal(expected.size, cases.length);
}

for (const kind of cases) test(`proxy booking trace: ${kind}`, { timeout: 6_000 }, async (t) => {
  const transcript = [];
  const ledger = new Ledger(0);
  const enter = Promise.withResolvers();
  const allow = Promise.withResolvers();
  const booked = Promise.withResolvers();
  const afterEntered = Promise.withResolvers();
  const responseClosed = Promise.withResolvers();
  const clientClosed = Promise.withResolvers();
  const firstBytes = Promise.withResolvers();
  const fetching = Promise.withResolvers();
  const eventSeen = Promise.withResolvers();
  const write = (...x) => transcript.push(x);
  const path = kind === 'free' ? '/v1/free' : '/v1/finish';
  const ID = 'hold:one';
  let now = 1000;
  let stream;
  let closing;
  let asked = false;
  let settled = false;
  if (kind === 'filter-deadline' || stalled.has(kind)) t.mock.timers.enable({ apis: ['setTimeout'] });

  const observed = channel('http.server.request.start');
  const observe = ({ request, response }) => {
    if (request.url !== path || request.method !== 'POST') return;
    response.sendDate = false;
    response.once('close', responseClosed.resolve);
    const writeHead = response.writeHead;
    const push = response.write;
    const end = response.end;
    response.writeHead = function (status, headers, ...rest) {
      write('wire.head', status, headers);
      return writeHead.call(this, status, headers, ...rest);
    };
    response.write = function (bytes, ...rest) {
      write('wire.write', Buffer.from(bytes).toString('hex'));
      return push.call(this, bytes, ...rest);
    };
    response.end = function (bytes, ...rest) {
      write('wire.end', bytes === undefined || typeof bytes === 'function' ? null : Buffer.from(bytes).toString('hex'));
      return end.call(this, bytes, ...rest);
    };
  };
  observed.subscribe(observe);
  t.after(() => observed.unsubscribe(observe));

  const reply = (text, status = 200) => new Response(text, { status, headers: { 'content-type': status === 200 ? 'application/json' : 'text/plain', 'x-request-id': 'fixed-id' } });
  const error = (code) => Object.assign(new Error('fixture network error'), { code });
  const proxy = await startModelProxy({
    policy: {
      id: 'trace', routes: [{method:'POST', path:'/v1/finish'}, {method:'POST', path:'/v1/free', free:true}],
      keyOf: (h) => String(h.authorization ?? '').replace(/^Bearer /, ''), authHeaders: () => ({}),
      apply: (body) => body, modelOf: (body) => body.model, answers: () => kind !== 'filter-side',
      filtered: (text) => text.includes('"filter-stop"'),
      cut: (text) => text.includes('"cut"') ? { outputTokens: 2 } : undefined,
      limitOutput: (body, n) => ({ ...body, max_tokens: n }),
      inputReadOf: () => ({ input: 4, cacheRead: 3 }),
      usageOf: (text) => text.includes('"usage"') ? TOKENS : undefined,
    },
    model: 'm', origin: 'https://provider.invalid', credential: () => 'fixture-credential',
    price: (model, usage) => { write('price', model, usage); return PRICE; },
    now: () => { write('clock', now); return now; },
    stallMs: stalled.has(kind) ? 1_000 : 20_000,
    hooks: {
      beforeRequest: async ({signal, ...details}) => {
        asked = true;
        write('before', details, signal?.aborted);
        enter.resolve();
        if (kind === 'late-hold' || kind === 'cancel-admission') await allow.promise;
        if (kind === 'cancel-admission') {
          assert.equal(signal.aborted, true);
          throw new Error('cancelled admission');
        }
        ledger.hold(ID, HOLD);
        write('ledger.hold', ID, ledger.held(), ledger.spent());
        return kind === 'cap-limited' ? { id: ID, outputTokensMax: 20 } : { id: ID };
      },
      responded: async (ids, ticket) => { write('responded', ids, ticket, ledger.held()); },
      began: (ticket) => write('began', ticket),
      afterRequest: async (usage, ticket, ended) => {
        write('after', usage, ticket, ended, ledger.held(), ledger.spent());
        afterEntered.resolve();
        if (kind === 'filter-drain') await allow.promise;
        if (kind === 'booking-error') {
          booked.resolve();
          throw new Error('fixture booking failure');
        }
        const entry = ledger.settle(ticket.id, ended);
        write('ledger.settle', ticket.id, entry, ledger.held(), ledger.spent(), ledger.holds(ticket.id));
        settled = true;
        booked.resolve();
      },
    },
    turn: {
      begin: () => {
        write('turn.begin');
        if (kind === 'turn-hook-error') throw new Error('fixture turn hook failure');
        return { open: (facts) => write('turn.open', facts), end: () => write('turn.end') };
      },
    },
    onFiltered: () => {
      write('onFiltered', ledger.held());
      if (kind === 'filter-reentrant') close();
      eventSeen.resolve();
    },
    onCut: (cut) => write('onCut', cut, ledger.held()),
    onFinal: (message, code) => write('onFinal', code, message),
    onResponse: (info) => write('onResponse', info),
    providerError: (info) => write('providerError', info),
    log: (message, detail) => {
      write('log', message, detail);
      if (kind === 'filter-log-reentrant' && message.endsWith('stopped the answer on its content filter')) close();
    },
    fetch: async (url, init) => {
      write('fetch', new URL(url).pathname, init.body);
      fetching.resolve();
      const { signal } = init;
      if (kind === 'connect') throw error('ECONNREFUSED');
      if (kind === 'reset') throw error('ECONNRESET');
      if (kind === 'gateway') return reply('timeout', 504);
      if (kind === 'free') return reply('no route', 404);
      if (kind === 'route-error') {
        init.answeredError({ usage: TOKENS, usd: 0.005 });
        return reply('answered with an error', 502);
      }
      if (kind === 'normal' || kind === 'booking-error') return reply(JSON.stringify({ usage: [7,2,1] }));
      if (kind === 'stall-before' || kind === 'abort-before-headers') return new Promise((_, reject) => signal.addEventListener('abort', () => {
        write('upstream.abort');
        reject(signal.reason);
      }, { once:true }));
      return new Response(new ReadableStream({
        start(controller) {
          stream = controller;
          signal.addEventListener('abort', () => {
            write('upstream.abort');
            try {
              if (kind === 'clean-abort') {
                controller.enqueue(buffered(event({ error: { message: 'aborted' } })));
                controller.close();
              } else {
                controller.error(signal.reason);
              }
            } catch {}
          }, { once: true });
          const start = filtered.has(kind) ? FILTER : kind === 'provider-error-first' ? REFUSAL : OUTPUT;
          controller.enqueue(buffered(start));
          if (kind === 'http-body-cut' || kind === 'body-cut') controller.error(error('ECONNRESET'));
          if (['sse', 'model-cut', 'cap-limited', 'filter-side'].includes(kind)) {
            if (kind === 'model-cut' || kind === 'cap-limited') controller.enqueue(buffered(CUT));
            controller.enqueue(buffered(USAGE));
            controller.close();
          }
        },
      }), { status: kind === 'http-body-cut' ? 429 : 200, headers: {'content-type':'text/event-stream', 'x-request-id': 'fixed-id'} });
    },
  }, KEY);
  function close() {
    if (closing) return closing;
    write('close.call', ledger.held());
    return closing = proxy.close().then(() => write('close.return', ledger.held(), ledger.spent()));
  }
  let response;
  let body = '';
  const client = request(new URL(path, proxy.url), {method:'POST', headers:{authorization:`Bearer ${KEY}`, 'content-type':'application/json'}});
  client.on('response', (res) => {
    response = { status: res.statusCode, headers: res.rawHeaders };
    res.on('data', (chunk) => { body += chunk.toString(); firstBytes.resolve(); });
    res.on('error', () => {});
  });
  client.on('error', () => {});
  client.on('close', clientClosed.resolve);
  t.after(async () => {
    client.destroy();
    try { stream?.close(); } catch {}
    allow.resolve();
    await (closing ?? proxy.close());
  });
  client.end(JSON.stringify({ model:'m', input:'fixture', max_tokens:100 }));

  if (kind === 'late-hold' || kind === 'cancel-admission') {
    await enter.promise;
    client.destroy();
    await responseClosed.promise;
    allow.resolve();
  }
  if (kind === 'abort-before-headers') {
    await fetching.promise;
    now = 1025;
    write('client.destroy', body);
    client.destroy();
    await responseClosed.promise;
  }
  if (closeKinds.has(kind)) {
    await firstBytes.promise;
    now = 1025;
    write('client.destroy', body);
    client.destroy();
    await responseClosed.promise;
  }
  if (kind === 'filter-drain' || kind === 'filter-reentrant') {
    await eventSeen.promise;
    stream.enqueue(buffered(USAGE));
    stream.close();
    if (kind === 'filter-drain') {
      await afterEntered.promise;
      close();
      await ready();
      assert.equal(ledger.held(), HOLD.usd);
      allow.resolve();
    }
  }
  if (kind === 'filter-deadline') {
    close();
    t.mock.timers.tick(5_000);
  }
  if (stalled.has(kind)) {
    if (kind === 'stall-after') await firstBytes.promise;
    else await fetching.promise;
    t.mock.timers.tick(1_000);
  }
  if (kind !== 'free' && kind !== 'cancel-admission') await booked.promise;
  await clientClosed.promise;
  const closed = close();
  await closed;
  await ready();
  assert.equal(asked, kind !== 'free');
  assert.equal(settled, !['free','cancel-admission','booking-error'].includes(kind));
  write('client', response, body);
  const serialized = JSON.stringify({ kind, transcript });
  if (capture) appendFileSync(fixture, serialized + '\n');
  else assert.equal(serialized, expected.get(kind));
});
