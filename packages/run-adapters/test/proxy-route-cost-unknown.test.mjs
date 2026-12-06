// A host route's error answer whose cost it cannot say (serve's model-route forMessagesClients: a request not streamed
// whose answer failed in words, a provider's 5xx or a transport error, the provider may have run and billed): the route
// answers its client a Messages error, as a client that asked for one whole reads one, and says on the request's init
// (`costUnknown`) that its cost is unknown. The proxy books it as an answer that ended in an error, at an unknown cost, in
// its words, never as a provider's error status at nothing. A route that says nothing, and the network, keep the status
// rule. No network: the provider is a scripted fetch.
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

/** One request through the proxy, its route answering `status` with a Messages error, and saying its cost is unknown
 *  when `says`: how the proxy ended it, and what the client read. */
async function endOf(t, status, says) {
  const ends = [];
  const hooks = { beforeRequest: async () => ({ turn: 1 }), afterRequest: async (usage, _ticket, ended) => void ends.push({ usage, ended }) };
  const fetch = async (_url, init) => {
    if (says) init.costUnknown();
    return new Response(errorBody(), { status, headers: { 'content-type': 'application/json' } });
  };
  const p = await startModelProxy({ policy, model: 'main-model', origin: 'https://provider.invalid', credential: () => 'provider-secret', hooks, price: () => 0.001, log: () => {}, fetch }, KEY);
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
