// A host route's error answer that stands for a request its provider answered (serve's model-route forMessagesClients: a
// request not streamed whose answer failed in words, a provider's 5xx or a transport error, or failed after the model
// began): the route answers its client a Messages error, as a client that asked for one whole reads one, and says so on
// the request's init (`answeredError`), with what it read of the answer. The proxy books it as an answer that ended in an
// error, in its words: at the cost the route read stated, else its usage at the table's price, else at an unknown cost.
// Never a provider's error status at nothing, nor a gateway's timeout. A route that says nothing, and the network, keep
// the status rule. No network: the provider is a scripted fetch.
import assert from 'node:assert/strict';
import { request } from 'node:http';
import { test } from 'node:test';
import { startModelProxy } from '@parcha/agentrun-kernel/host';

const KEY = 'session-key-for-tests';
const policy = {
  id: 'test',
  routes: [{ method: 'POST', path: '/v1/test' }],
  keyOf: (headers) => String(headers.authorization ?? '').replace(/^Bearer /, ''),
  authHeaders: (credential) => ({ authorization: `Bearer ${credential}` }),
  apply: (body) => body,
  usageOf: () => undefined,
};
const WORDS = '502 Provider returned error';
const errorBody = () => JSON.stringify({ type: 'error', error: { type: 'api_error', message: WORDS } });

/** One request through the proxy, its route answering `status` with a Messages error, and saying it answered in an
 *  error, with `says` as what it read, when `says` is given: how the proxy ended it, and what the client read. */
async function endOf(t, status, says) {
  const ends = [];
  const hooks = { beforeRequest: async () => ({ turn: 1 }), afterRequest: async (usage, _ticket, ended) => void ends.push({ usage, ended }) };
  const fetch = async (_url, init) => {
    if (says) init.answeredError(says === true ? undefined : says);
    return new Response(errorBody(), { status, headers: { 'content-type': 'application/json' } });
  };
  const p = await startModelProxy({ policy, model: 'main-model', origin: 'https://provider.invalid', credential: () => 'provider-secret', hooks, price: (_model, usage) => (usage.input + usage.output) / 1e6, log: () => {}, fetch }, KEY);
  t.after(() => p.close());
  const { hostname, port } = new URL(p.url);
  const read = await new Promise((resolve) => {
    const req = request({ host: hostname, port, method: 'POST', path: '/v1/test', headers: { 'content-type': 'application/json', authorization: `Bearer ${KEY}` } }, (res) => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => (text += chunk));
      res.on('end', () => resolve({ status: res.statusCode, text }));
      res.on('error', () => resolve({ status: res.statusCode, text }));
    });
    req.on('error', () => resolve({ status: 0, text: '' }));
    req.end('{"model":"main-model"}');
  });
  assert.equal(ends.length, 1, 'booked once');
  return { ...ends[0], read };
}

test("a route's error answer it says has an unknown cost is booked as an answer that ended in its error, at an unknown cost; its client reads the error", async (t) => {
  const { usage, ended, read } = await endOf(t, 502, true);
  assert.deepEqual(ended, { end: 'answered', usd: null, label: 'error', reason: WORDS });
  assert.equal(usage.usd, null);
  assert.equal(read.status, 502);
  assert.equal(JSON.parse(read.text).error.message, WORDS);
});

test("a guard: the same error answer, the route saying nothing, is a provider's error status at nothing", async (t) => {
  const { usage, ended } = await endOf(t, 502, false);
  assert.deepEqual(ended, { end: 'nothing', label: 'status' });
  assert.equal(usage.usd, 0);
});

test("a route's error answer that read the usage its provider reported before the error is booked at that usage at the table's price; one that read a stated cost, at that cost", async (t) => {
  const priced = await endOf(t, 500, { usage: { input: 2_000, output: 300, cacheRead: 0 } });
  assert.deepEqual(priced.ended, { end: 'answered', usd: 2_300 / 1e6, label: 'error', reason: WORDS });
  assert.equal(priced.usage.input, 2_000, JSON.stringify(priced.usage));
  assert.equal(priced.usage.estimated, true, "the table's price");
  const stated = await endOf(t, 500, { usage: { input: 2_000, output: 300, cacheRead: 0 }, usd: 0.0042 });
  assert.deepEqual(stated.ended, { end: 'answered', usd: 0.0042, label: 'error', reason: WORDS, tableUsd: 2_300 / 1e6 });
  assert.equal(stated.usage.estimated, undefined, 'what was paid, as stated');
  const statedOnly = await endOf(t, 500, { usd: 0.0042 });
  assert.deepEqual(statedOnly.ended, { end: 'answered', usd: 0.0042, label: 'error', reason: WORDS, tableUsd: null });
  const none = await endOf(t, 500, { usage: { input: 0, output: 0, cacheRead: 0 } });
  assert.equal(none.ended.usd, null, 'no tokens and no cost read: unknown');
});

test("a route's 504 or 524 it says its provider answered is booked as its error, in its words, not a gateway's timeout", async (t) => {
  for (const status of [504, 524]) {
    const { ended } = await endOf(t, status, true);
    assert.deepEqual(ended, { end: 'answered', usd: null, label: 'error', reason: WORDS }, String(status));
  }
  const { ended } = await endOf(t, 504, false);
  assert.deepEqual(ended, { end: 'lost', label: 'gateway_timeout' }, 'a guard: without the route\'s word, the timeout rule');
});
