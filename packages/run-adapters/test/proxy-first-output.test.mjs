// The model proxy tells its host the model began its output (hooks.began, the run's loop.model.first_token step mark)
// once, at the event that shows it, read whole: a provider's stream comes in pieces cut anywhere, mid-JSON included, so a
// first output event split across two pieces is told at the piece that ends it, never missed and never told twice. No
// network: the provider is a fetch whose answer the test sends a piece at a time.
import assert from 'node:assert/strict';
import { request } from 'node:http';
import { test } from 'node:test';
import * as host from '@parcha/agentrun-kernel/host';

const { startModelProxy } = host;

const KEY = 'session-key-for-tests';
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
const START = 'event: message_start\ndata: {"type":"message_start","message":{"id":"msg_1"}}\n\n';
const BLOCK = 'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}\n\n';
const DELTA = 'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"Hi."}}\n\n';
const STOP = 'event: message_stop\ndata: {"type":"message_stop"}\n\n';

/** Turns of the event loop until `ready()` holds. */
async function until(ready, what) {
  for (let turns = 0; !ready(); turns++) {
    if (turns > 200_000) throw new Error(`never: ${what}`);
    await new Promise((resolve) => setImmediate(resolve));
  }
}

/** A proxy whose provider's answer the test sends a piece at a time (`piece`), and what the client has of it. `began`:
 *  each ticket the proxy told the model's output began on. */
async function piecedProxy(t) {
  const began = [];
  let stream;
  let asked = false;
  const fetch = () => {
    asked = true;
    return Promise.resolve(new Response(new ReadableStream({ start: (c) => void (stream = c) }), { status: 200, headers: { 'content-type': 'text/event-stream' } }));
  };
  const hooks = {
    beforeRequest: async () => ({ turn: 1 }),
    afterRequest: async () => {},
    began: (ticket) => void began.push(ticket),
  };
  const p = await startModelProxy({ policy, model: 'main-model', origin: 'https://provider.invalid', credential: () => 'provider-secret', hooks, price: () => 0.001, log: () => {}, fetch }, KEY);
  t.after(() => p.close());
  const { hostname, port } = new URL(p.url);
  const got = { body: '', ended: false };
  const req = request({ host: hostname, port, method: 'POST', path: '/v1/test', headers: { 'content-type': 'application/json', authorization: `Bearer ${KEY}` } }, (res) => {
    res.setEncoding('utf8');
    res.on('data', (text) => (got.body += text));
    res.on('end', () => (got.ended = true));
  });
  req.end(JSON.stringify({ model: 'main-model', messages: [{ role: 'user', text: 'Hello.' }] }));
  await until(() => asked && stream !== undefined, 'the request reached the provider');
  /** One piece of the answer, and the client has every event it ends (the proxy passes on whole events alone). A piece
   *  that ends none is given a moment: what is said of it is that nothing was told then. */
  let sent = '';
  const piece = async (text) => {
    sent += text;
    stream.enqueue(encode(text));
    const whole = sent.slice(0, sent.lastIndexOf('\n\n') + 2);
    await until(() => got.body.replace(/^: keepalive\n\n/gm, '').length >= whole.length, 'the client has the events the piece ends');
    await new Promise((resolve) => setTimeout(resolve, 20));
  };
  const end = async () => {
    stream.close();
    await until(() => got.ended, 'the answer ended');
  };
  return { began, piece, end };
}

test('a first output event split mid-JSON across two pieces is told once, at the piece that ends it', async (t) => {
  const { began, piece, end } = await piecedProxy(t);
  await piece(START);
  assert.equal(began.length, 0, 'a message start is no output');
  const cut = BLOCK.indexOf('"content_block":{') + 5;
  await piece(BLOCK.slice(0, cut));
  assert.equal(began.length, 0, 'half an event shows nothing yet');
  await piece(BLOCK.slice(cut));
  assert.deepEqual(began, [{ turn: 1 }], 'the event whole: the output began, told once with the request\'s ticket');
  await piece(DELTA);
  await piece(STOP);
  await end();
  assert.equal(began.length, 1, 'told once for the answer');
});

test('a first output event whose data line ends in one piece and its blank line in the next is told at the blank line, once', async (t) => {
  const { began, piece, end } = await piecedProxy(t);
  await piece(START + BLOCK.slice(0, -1));
  assert.equal(began.length, 0, 'an event is whole at its blank line');
  await piece(BLOCK.slice(-1) + DELTA);
  assert.equal(began.length, 1);
  await piece(STOP);
  await end();
  assert.equal(began.length, 1);
});
