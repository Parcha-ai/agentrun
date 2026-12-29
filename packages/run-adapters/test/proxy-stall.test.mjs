// A provider that takes a request and then sends nothing (its headers and first event, then silence; or not even its
// headers) is stopped by the session's model proxy at its stall bound, never left to the transport. Node's fetch cut such
// an answer after 5 minutes as "terminated", which every client retries: a run on a provider that went silent stayed
// working with no words, a request at a time. Stopped by the proxy, the client is told in words it does not ask again on,
// the request is booked once, a host that ends turns (onFinal) is told, and the turn's next answer request is refused
// until the host opens its next turn. While the bound runs, the client of a stream begun is written a keepalive comment
// each KEEPALIVE_MS with nothing written, between events only: a client's transport that drops a stream silent for 5
// minutes would otherwise ask again before a bound longer than that ends it. The bound runs on mocked timers: the test
// moves the clock, never waits on it. No network: the provider is a fetch that answers what the test tells it to. Neither
// timer holds a process open: the last test starts a host of its own, on real timers, and sees it exit.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { channel } from 'node:diagnostics_channel';
import { once } from 'node:events';
import { request } from 'node:http';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import * as host from '@parcha/agentrun-kernel/host';

const { startModelProxy } = host;

const KEY = 'session-key-for-tests';
const STALL_MS = 60_000;
/** The proxy's words and code for a request it stopped at the bound, as a client reads them. */
const MODEL_STALLED = 'model_stalled';
const stalledWords = (ms) => `the model sent nothing for ${Math.round(ms / 1000)} s, so the request was stopped. Try again in a few minutes`;
/** The default bound: 4 minutes. */
const MODEL_STALL_MS = 240_000;
const policy = {
  id: 'test',
  routes: [{ method: 'POST', path: '/v1/test' }],
  keyOf: (headers) => String(headers.authorization ?? '').replace(/^Bearer /, ''),
  authHeaders: (credential) => ({ authorization: `Bearer ${credential}` }),
  apply: (body) => body,
  modelOf: (body) => body.model,
  usageOf: () => undefined,
};
const encode = (text) => new TextEncoder().encode(text);
const FIRST_EVENT = 'event: message_start\ndata: {"type":"message_start","message":{"id":"msg_1"}}\n\n';

/** Turns of the event loop (never a timer: those are mocked) until `ready()` holds. */
async function until(ready, what) {
  for (let turns = 0; !ready(); turns++) {
    if (turns > 200_000) throw new Error(`never: ${what}`);
    await new Promise((resolve) => setImmediate(resolve));
  }
}

/** A proxy over a provider each request of which the test drives: `answers[i]` is the i-th request's, with `head()` to
 *  send its headers, `piece(text)` to send a piece, `end()` to close it, and `aborted` once the proxy stopped it before
 *  it ended. */
async function drivenProxy(t, { onFinal, stallMs, watch, keepAlive } = {}) {
  const answers = [];
  const booked = [];
  const finals = [];
  const fetch = (_url, init) => new Promise((resolve, reject) => {
    let stream;
    const answer = {
      aborted: false,
      ended: false,
      head: () => resolve(new Response(new ReadableStream({ start: (c) => void (stream = c) }), { status: 200, headers: { 'content-type': 'text/event-stream' } })),
      piece: (text) => stream.enqueue(encode(text)),
      end: () => { answer.ended = true; stream.close(); },
      // The route's word that its provider sent something it holds back (ProviderHeard), as the host's translation tells it.
      heard: () => init.heard(),
    };
    // The proxy lets go of every request once its client is answered; only an abort before the answer ended stops it.
    init.signal.addEventListener('abort', () => {
      if (answer.ended) return;
      answer.aborted = true;
      const reason = init.signal.reason;
      if (stream) stream.error(reason);
      else reject(reason);
    }, { once: true });
    answers.push(answer);
  });
  const hooks = {
    beforeRequest: async () => ({ turn: 1 }),
    afterRequest: async (usage, _ticket, ended) => void booked.push({ usage, ended }),
  };
  const p = await startModelProxy({
    policy: watch ? { ...policy, watch } : policy,
    model: 'main-model', origin: 'https://provider.invalid', credential: () => 'provider-secret', hooks, price: () => 0.001, log: () => {}, fetch,
    ...(stallMs === undefined ? {} : { stallMs }),
    ...(keepAlive === undefined ? {} : { keepAlive }),
    ...(onFinal ? { onFinal: (message, code) => void finals.push({ message, code }) } : {}),
  }, KEY);
  t.after(() => p.close());
  const { hostname, port } = new URL(p.url);
  /** One request from the client: its status, headers and body as they come, and whether it ended. */
  const send = () => {
    const got = { status: undefined, type: undefined, body: '', ended: false, failed: false };
    const req = request({ host: hostname, port, method: 'POST', path: '/v1/test', headers: { 'content-type': 'application/json', authorization: `Bearer ${KEY}` } }, (res) => {
      got.status = res.statusCode;
      got.type = res.headers['content-type'];
      res.setEncoding('utf8');
      res.on('data', (text) => (got.body += text));
      res.on('end', () => (got.ended = true));
      res.on('error', () => (got.failed = true));
    });
    req.on('error', () => (got.failed = true));
    got.destroy = () => req.destroy();
    req.end(JSON.stringify({ model: 'main-model', messages: [{ role: 'user', text: 'Hello.' }] }));
    return got;
  };
  /** One request from a client that reads its first piece and then nothing until `resume()`. */
  const sendPaused = () => {
    const got = { body: '', ended: false, failed: false, resume: () => {} };
    const req = request({ host: hostname, port, method: 'POST', path: '/v1/test', headers: { 'content-type': 'application/json', authorization: `Bearer ${KEY}` } }, (res) => {
      res.setEncoding('utf8');
      res.once('data', (text) => {
        got.body += text;
        res.pause();
        got.resume = () => { res.on('data', (more) => (got.body += more)); res.resume(); };
      });
      res.on('end', () => (got.ended = true));
      res.on('error', () => (got.failed = true));
    });
    req.on('error', () => (got.failed = true));
    req.end(JSON.stringify({ model: 'main-model', messages: [{ role: 'user', text: 'Hello.' }] }));
    return got;
  };
  return { answers, booked, finals, send, sendPaused, proxy: p };
}

/** The blocks of a stream that are comments alone (a keepalive), which no client reads as an event. */
const isComment = (block) => block.split('\n').every((line) => line.startsWith(':'));
/** The data of the stream's events, parsed, as a client reads them: comments read past. */
const eventsOf = (body) => body.split('\n\n').filter(Boolean).filter((block) => !isComment(block)).map((event) => ({ name: /^event: (.*)$/m.exec(event)?.[1], data: JSON.parse(/^data: (.*)$/m.exec(event)[1]) }));
/** How many keepalive comments the stream holds, each a block of its own (between two events, never inside one). */
const keepalivesOf = (body) => body.split('\n\n').filter((block) => block === ': keepalive').length;
const { KEEPALIVE_MS } = host;

test('the stall bound is 4 minutes, under the 5 minutes Node fetch waits, and its words say none of what a client asks again on', () => {
  assert.equal(host.MODEL_STALL_MS, MODEL_STALL_MS);
  assert.ok(MODEL_STALL_MS < 300_000);
  assert.equal(host.MODEL_STALLED, MODEL_STALLED);
  assert.equal(host.stalledWords?.(MODEL_STALL_MS), stalledWords(MODEL_STALL_MS));
  // pi-ai's retry reads a status code, "timeout"/"timed out", "terminated" or a stream's early end as worth asking again.
  assert.doesNotMatch(stalledWords(MODEL_STALL_MS), /(?<![a-z0-9])(?:429|500|502|503|504|520|524)(?![a-z0-9])|timed? out|timeout|terminated|ended without|stream ended/i);
  assert.equal(stalledWords(MODEL_STALL_MS), 'the model sent nothing for 240 s, so the request was stopped. Try again in a few minutes');
});

test('an answer whose provider goes silent after its first event is stopped at the bound: the client reads an error event in the stall\'s words and the end, it is booked once, and the host ends the turn', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { answers, booked, finals, send } = await drivenProxy(t, { onFinal: true, stallMs: STALL_MS });
  const got = send();
  await until(() => answers.length === 1, 'the request reached the provider');
  answers[0].head();
  answers[0].piece(FIRST_EVENT);
  await until(() => got.body.includes('message_start'), 'the client has the first event');
  t.mock.timers.tick(STALL_MS - 1);
  await until(() => true, 'a turn');
  assert.equal(answers[0].aborted, false, 'one ms short of the bound, the request goes on');
  t.mock.timers.tick(1);
  await until(() => got.ended || got.failed, 'the client\'s answer ended');
  assert.equal(answers[0].aborted, true, 'the provider\'s request was stopped');
  assert.equal(got.status, 200);
  assert.equal(got.ended, true, 'the stream ends, it is not cut');
  const events = eventsOf(got.body);
  assert.deepEqual(events.map((event) => event.name), ['message_start', 'error']);
  const words = stalledWords(STALL_MS);
  assert.deepEqual(events[1].data, { type: 'error', code: MODEL_STALLED, message: words, error: { type: 'agentrun_proxy', code: MODEL_STALLED, message: words } });
  await until(() => booked.length === 1, 'the request was booked');
  assert.equal(booked[0].usage.usd, null, 'cut short: its cost is unknown');
  assert.deepEqual(finals, [{ message: words, code: MODEL_STALLED }]);
});

test('a request whose provider never sends its headers is stopped at the bound and answered at the refused status with the stall\'s code and words', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { answers, booked, finals, send } = await drivenProxy(t, { onFinal: true, stallMs: STALL_MS });
  const got = send();
  await until(() => answers.length === 1, 'the request reached the provider');
  t.mock.timers.tick(STALL_MS);
  await until(() => got.ended || got.failed, 'the client\'s answer ended');
  assert.equal(answers[0].aborted, true);
  assert.equal(got.status, 400, 'a status no client asks again on');
  assert.deepEqual(JSON.parse(got.body), { error: { message: stalledWords(STALL_MS), type: 'agentrun_proxy', code: MODEL_STALLED } });
  await until(() => booked.length === 1, 'the request was booked');
  assert.deepEqual(finals, [{ message: stalledWords(STALL_MS), code: MODEL_STALLED }]);
});

test('after a stall, a host that ends turns has its client\'s next answer request refused unsent until it opens its next turn', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { answers, send, proxy } = await drivenProxy(t, { onFinal: true, stallMs: STALL_MS });
  const first = send();
  await until(() => answers.length === 1, 'the request reached the provider');
  t.mock.timers.tick(STALL_MS);
  await until(() => first.ended || first.failed, 'the first answer ended');
  const again = send();
  await until(() => again.ended || again.failed, 'the retry was answered');
  assert.equal(again.status, 400);
  assert.match(JSON.parse(again.body).error.message, /stopped after 60 s with nothing from the model/);
  assert.equal(answers.length, 1, 'the retry never reached the provider');
  proxy.openTurn();
  send();
  await until(() => answers.length === 2, 'the next turn\'s request reached the provider');
});

test('with no host that ends turns, the client is told the same, and its next request goes to the provider', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { answers, finals, send } = await drivenProxy(t, { stallMs: STALL_MS });
  const first = send();
  await until(() => answers.length === 1, 'the request reached the provider');
  t.mock.timers.tick(STALL_MS);
  await until(() => first.ended || first.failed, 'the first answer ended');
  assert.equal(first.status, 400);
  assert.equal(JSON.parse(first.body).error.code, MODEL_STALLED);
  assert.deepEqual(finals, []);
  send();
  await until(() => answers.length === 2, 'the next request reached the provider');
});

test('an answer that keeps coming is never stopped, however long it takes: each piece starts the bound again', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { answers, booked, finals, send } = await drivenProxy(t, { onFinal: true, stallMs: STALL_MS });
  const got = send();
  await until(() => answers.length === 1, 'the request reached the provider');
  t.mock.timers.tick(STALL_MS - 1);
  answers[0].head();
  answers[0].piece(FIRST_EVENT);
  await until(() => got.body.includes('message_start'), 'the client has the first event');
  // Ten pieces, each one ms short of the bound after the last: ten bounds in all, never one with nothing.
  for (let i = 0; i < 10; i++) {
    t.mock.timers.tick(STALL_MS - 1);
    const before = got.body.length;
    answers[0].piece(`event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"${i}"}}\n\n`);
    await until(() => got.body.length > before, `piece ${i} reached the client`);
  }
  answers[0].end();
  await until(() => got.ended, 'the answer ended');
  assert.equal(answers[0].aborted, false);
  assert.equal(eventsOf(got.body).filter((event) => event.name === 'error').length, 0);
  await until(() => booked.length === 1, 'the request was booked');
  assert.deepEqual(finals, []);
});

test('the default bound applies when the host sets none', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { answers, send } = await drivenProxy(t, { onFinal: true });
  const got = send();
  await until(() => answers.length === 1, 'the request reached the provider');
  t.mock.timers.tick(MODEL_STALL_MS - 1);
  await until(() => true, 'a turn');
  assert.equal(answers[0].aborted, false);
  t.mock.timers.tick(1);
  await until(() => got.ended || got.failed, 'the client\'s answer ended');
  assert.equal(JSON.parse(got.body).error.message, stalledWords(MODEL_STALL_MS));
});

test('a stream its provider holds is kept alive for its client: a comment each KEEPALIVE_MS with nothing written, only between two events, until the bound stops it', async (t) => {
  assert.equal(KEEPALIVE_MS, 60_000);
  assert.ok(KEEPALIVE_MS * 5 <= 300_000, 'well inside the 5 minutes a client\'s transport waits on a silent stream');
  t.mock.timers.enable({ apis: ['setTimeout'] });
  // A local model's bound: far past the 5 minutes, so the client must be kept from dropping the stream before it.
  const LONG_MS = 30 * 60_000;
  const { answers, booked, finals, send } = await drivenProxy(t, { onFinal: true, stallMs: LONG_MS });
  const got = send();
  await until(() => answers.length === 1, 'the request reached the provider');
  answers[0].head();
  answers[0].piece(FIRST_EVENT);
  await until(() => got.body.includes('message_start'), 'the client has the first event');
  for (let n = 1; n <= 5; n++) {
    t.mock.timers.tick(KEEPALIVE_MS);
    await until(() => keepalivesOf(got.body) === n, `keepalive ${n}`);
  }
  assert.equal(answers[0].aborted, false, 'the provider\'s request goes on: the keepalive is no answer of its');
  // An event not yet ended (its data line whole, which the client is sent, and no blank line after), then nothing: the
  // client is never written a comment inside an event.
  answers[0].piece('event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"type":"text_delta","text":"hi"}}\n');
  await until(() => got.body.includes('content_block_delta'), 'the client has the event begun');
  t.mock.timers.tick(KEEPALIVE_MS);
  await until(() => true, 'a turn');
  t.mock.timers.tick(KEEPALIVE_MS);
  await until(() => true, 'a turn');
  assert.equal(keepalivesOf(got.body), 5, 'none inside an event');
  answers[0].piece('\n');
  await until(() => got.body.endsWith('}}\n\n'), 'the client has the event\'s end');
  t.mock.timers.tick(KEEPALIVE_MS);
  await until(() => keepalivesOf(got.body) === 6, 'keepalive 6, after the event ended');
  // The bound still counts the provider's silence alone: the stream ends in the stall's error event.
  t.mock.timers.tick(LONG_MS);
  await until(() => got.ended || got.failed, 'the client\'s answer ended');
  assert.equal(answers[0].aborted, true);
  assert.deepEqual(eventsOf(got.body).map((event) => event.name), ['message_start', 'content_block_delta', 'error']);
  assert.equal(eventsOf(got.body)[2].data.message, stalledWords(LONG_MS));
  assert.ok(got.body.split('\n\n').filter(Boolean).every((block) => !block.startsWith(':') || block === ': keepalive'), got.body);
  await until(() => booked.length === 1, 'the request was booked');
  assert.deepEqual(finals.map((final) => final.code), [MODEL_STALLED]);
});

test('a stream whose provider sent its headers and no event yet is kept alive from its start, until the bound stops it', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const LONG_MS = 30 * 60_000;
  const { answers, booked, finals, send } = await drivenProxy(t, { onFinal: true, stallMs: LONG_MS });
  const got = send();
  await until(() => answers.length === 1, 'the request reached the provider');
  answers[0].head();
  // Nothing is written until the keepalive: it is what sends the client the headers. When the proxy starts its timer
  // is not seen from here, so the clock moves a keepalive each turn until the first reaches the client.
  await until(() => keepalivesOf(got.body) > 0 || void t.mock.timers.tick(KEEPALIVE_MS), 'keepalive 1, before any event');
  assert.equal(got.status, 200);
  assert.equal(got.type, 'text/event-stream');
  for (let n = 1; n <= 3; n++) {
    const before = keepalivesOf(got.body);
    t.mock.timers.tick(KEEPALIVE_MS);
    await until(() => keepalivesOf(got.body) > before, `another keepalive (${n}), still before any event`);
  }
  assert.equal(eventsOf(got.body).length, 0, 'no event: keepalives only');
  assert.equal(answers[0].aborted, false, 'the provider\'s request goes on');
  t.mock.timers.tick(LONG_MS);
  await until(() => got.ended || got.failed, 'the client\'s answer ended');
  assert.equal(answers[0].aborted, true);
  assert.deepEqual(eventsOf(got.body).map((event) => event.name), ['error']);
  assert.equal(eventsOf(got.body)[0].data.message, stalledWords(LONG_MS));
  await until(() => booked.length === 1, 'the request was booked');
  assert.deepEqual(finals.map((final) => final.code), [MODEL_STALLED]);
});

test('a client that reads no comment is written none (keepAlive: false): it has the provider\'s events alone, and the bound still ends a silent stream', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const LONG_MS = 30 * 60_000;
  const { answers, booked, finals, send } = await drivenProxy(t, { onFinal: true, stallMs: LONG_MS, keepAlive: false });
  const got = send();
  await until(() => answers.length === 1, 'the request reached the provider');
  answers[0].head();
  for (const text of ['one', 'two']) {
    answers[0].piece(`data: {"${text}":1}\n\n`);
    await until(() => got.body.includes(text), `the client has event ${text}`);
    for (let n = 0; n < 5; n++) {
      t.mock.timers.tick(KEEPALIVE_MS);
      await new Promise((resolve) => setImmediate(resolve));
    }
    assert.equal(got.body.endsWith(`data: {"${text}":1}\n\n`), true, 'nothing after it');
  }
  assert.equal(keepalivesOf(got.body), 0);
  assert.equal(answers[0].aborted, false);
  t.mock.timers.tick(LONG_MS);
  await until(() => got.ended || got.failed, 'the client\'s answer ended');
  assert.equal(answers[0].aborted, true);
  await until(() => booked.length === 1, 'the request was booked');
  assert.deepEqual(finals.map((final) => final.code), [MODEL_STALLED]);
});

test('a client waiting on headers is written nothing: the keepalive is for an event stream begun', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const LONG_MS = 30 * 60_000;
  const { answers, send } = await drivenProxy(t, { stallMs: LONG_MS });
  const got = send();
  await until(() => answers.length === 1, 'the request reached the provider');
  t.mock.timers.tick(KEEPALIVE_MS * 3);
  await until(() => true, 'a turn');
  assert.equal(got.status, undefined, 'no headers');
  assert.equal(got.body, '');
  answers[0].head();
  answers[0].piece(FIRST_EVENT);
  answers[0].end();
  await until(() => got.ended, 'the answer ended');
  assert.equal(keepalivesOf(got.body), 0, 'none: the answer came whole within a keepalive');
});

test('a route that holds back what its provider sends (a thinking block sent whole) and tells the proxy so is never stopped: each word starts the bound again', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { answers, booked, finals, send } = await drivenProxy(t, { onFinal: true, stallMs: STALL_MS });
  const got = send();
  await until(() => answers.length === 1, 'the request reached the provider');
  assert.equal(typeof answers[0].heard, 'function');
  answers[0].head();
  answers[0].piece(FIRST_EVENT);
  await until(() => got.body.includes('message_start'), 'the client has the first event');
  // Ten bounds' time with nothing written to the client, the route telling the proxy its provider is sending.
  for (let i = 0; i < 10; i++) {
    t.mock.timers.tick(STALL_MS - 1);
    answers[0].heard();
  }
  await until(() => true, 'a turn');
  assert.equal(answers[0].aborted, false, 'the provider was sending all along');
  answers[0].piece('event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n');
  answers[0].end();
  await until(() => got.ended, 'the answer ended');
  assert.deepEqual(eventsOf(got.body).map((event) => event.name), ['message_start', 'content_block_stop']);
  await until(() => booked.length === 1, 'the request was booked');
  assert.deepEqual(finals, []);
});

test('a stall after a data line, before the blank line that ends its event, ends that event first: the stall\'s error is an event of its own', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { answers, finals, send } = await drivenProxy(t, { onFinal: true, stallMs: STALL_MS });
  const got = send();
  await until(() => answers.length === 1, 'the request reached the provider');
  answers[0].head();
  answers[0].piece(FIRST_EVENT);
  answers[0].piece('event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"Hi"}}\n');
  await until(() => got.body.endsWith('"Hi"}}\n'), 'the client has the event\'s data line, and no blank line');
  t.mock.timers.tick(STALL_MS);
  await until(() => got.ended || got.failed, 'the client\'s answer ended');
  assert.equal(got.ended, true);
  const events = eventsOf(got.body);
  assert.deepEqual(events.map((event) => event.name), ['message_start', 'content_block_delta', 'error']);
  assert.deepEqual(events[1].data.delta, { type: 'text_delta', text: 'Hi' }, 'the event the client was in, whole');
  assert.equal(events[2].data.code, MODEL_STALLED);
  assert.equal(events[2].data.message, stalledWords(STALL_MS));
  assert.equal(finals.length, 1);
});

test('a stall inside a line the client was sent part of ends that line and its event: the stall\'s error is still an event of its own', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { answers, send } = await drivenProxy(t, { onFinal: true, stallMs: STALL_MS });
  const got = send();
  await until(() => answers.length === 1, 'the request reached the provider');
  answers[0].head();
  answers[0].piece(FIRST_EVENT);
  // The event is told healthy by its first data line, and passed as it comes: a second data line's start with it.
  answers[0].piece('event: content_block_delta\ndata: {"type":"content_block_delta","index":0}\ndata: {"pa');
  await until(() => got.body.endsWith('{"pa'), 'the client has part of a line');
  t.mock.timers.tick(STALL_MS);
  await until(() => got.ended || got.failed, 'the client\'s answer ended');
  assert.equal(got.ended, true);
  const blocks = got.body.split('\n\n').filter(Boolean);
  assert.equal(blocks.length, 3, got.body);
  const last = eventsOf(blocks.at(-1) + '\n\n')[0];
  assert.equal(last.name, 'error');
  assert.equal(last.data.code, MODEL_STALLED);
});

test('the route\'s word that its provider is sending never starts the bound while the proxy waits on a client that reads slowly', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { answers, booked, sendPaused } = await drivenProxy(t, { onFinal: true, stallMs: STALL_MS });
  const got = sendPaused();
  await until(() => answers.length === 1, 'the request reached the provider');
  answers[0].head();
  answers[0].piece(FIRST_EVENT);
  await until(() => got.body.includes('message_start'), 'the client has the first event, and reads no more');
  // More than the sockets hold: the proxy waits on the client to drain before it reads the provider again.
  const delta = `event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"${'x'.repeat(4000)}"}}\n\n`;
  answers[0].piece(delta.repeat(4096));
  answers[0].piece('event: message_stop\ndata: {"type":"message_stop"}\n\n');
  for (let turns = 0; turns < 2000; turns++) await new Promise((resolve) => setImmediate(resolve));
  answers[0].heard();
  t.mock.timers.tick(STALL_MS);
  await until(() => true, 'a turn');
  assert.equal(answers[0].aborted, false, 'the wait is the client\'s');
  got.resume();
  answers[0].end();
  await until(() => got.ended, 'the answer ended');
  assert.ok(got.body.endsWith('event: message_stop\ndata: {"type":"message_stop"}\n\n'));
  await until(() => booked.length === 1, 'the request was booked');
});

for (const release of ['drain', 'close']) {
  test(`backpressure holds the provider clock and releases both listeners on ${release}`, { timeout: 10_000 }, async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const blocked = Promise.withResolvers();
    const wire = [];
    const chunks = [];
    const partial = 'event: content_block_delta\ndata: {"type":"content_block_delta","index":0}\ndata: {"pa';
    const rest = 'rtial":true}\n\n';
    const requests = channel('http.server.request.start');
    const observe = ({ request, response }) => {
      if (request.method !== 'POST' || request.url !== '/v1/test') return;
      const write = response.write;
      response.write = function (bytes, ...args) {
        const text = String(bytes);
        wire.push(text);
        const accepted = write.call(this, bytes, ...args);
        if (!text.endsWith('{"pa')) return accepted;
        blocked.resolve({ response, drain: response.listeners('drain'), close: response.listeners('close') });
        return false;
      };
    };
    requests.subscribe(observe);
    t.after(() => requests.unsubscribe(observe));
    const { answers, booked, send } = await drivenProxy(t, {
      stallMs: STALL_MS,
      watch: () => ({ chunk: (text) => chunks.push(text) }),
    });
    const got = send();
    try {
      await until(() => answers.length === 1, 'the request reached the provider');
      const [answer] = answers;
      answer.head();
      answer.piece(FIRST_EVENT);
      await until(() => got.body.includes('message_start'), 'the client received the first event');
      answer.piece(partial);
      const { response, drain, close } = await blocked.promise;
      const drainWait = response.listeners('drain').find((listener) => !drain.includes(listener));
      const closeWait = response.listeners('close').find((listener) => !close.includes(listener));
      assert.ok(drainWait && closeWait, 'the write waits for either drain or close');

      answer.piece(rest);
      answer.heard();
      t.mock.timers.tick(Math.max(STALL_MS, KEEPALIVE_MS));
      await new Promise(setImmediate);
      assert.equal(answer.aborted, false, 'backpressure does not spend the provider stall bound');
      assert.doesNotMatch(wire.join(''), /: keepalive/, 'no keepalive inside the partial event');
      assert.deepEqual(chunks, [FIRST_EVENT, partial], 'the provider remainder is still unread');

      if (release === 'drain') {
        response.emit('drain');
        answer.end();
        await until(() => got.ended, 'the client received the completed event');
        assert.equal(got.body, FIRST_EVENT + partial + rest);
      } else {
        got.destroy();
      }
      await until(() => booked.length === 1, 'the request settled');
      assert.equal(response.listeners('drain').includes(drainWait), false);
      assert.equal(response.listeners('close').includes(closeWait), false);
    } finally {
      got.destroy();
    }
  });
}

test('the bound and the keepalive hold no process open: a host that closed its proxy while a provider never ended a stopped answer exits', async (t) => {
  // fixtures/proxy-closed.mjs closes its proxy with one such answer open and never exits itself. A timer of the proxy's
  // left holding the process would keep it for the keepalive's minute or the bound's four.
  const child = spawn(process.execPath, [fileURLToPath(new URL('./fixtures/proxy-closed.mjs', import.meta.url))], { stdio: ['ignore', 'pipe', 'inherit'] });
  const kill = setTimeout(() => child.kill('SIGKILL'), 30_000);
  t.after(() => { clearTimeout(kill); child.kill('SIGKILL'); });
  let out = '';
  child.stdout.setEncoding('utf8').on('data', (chunk) => { out += chunk; });
  const [code, signal] = await once(child, 'close');
  assert.equal(out.trim(), 'closed', 'the host closed its proxy');
  assert.equal(signal, null, 'the host was still running 30 s after it started, its proxy closed');
  assert.equal(code, 0);
});
