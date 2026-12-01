// A request body the proxy forwards is cut by its host first (ModelProxyHooks.cutRequest): every string of the body its
// policy shaped (each value, each object's name, a number's digits) passes through the cut before the body is admitted,
// measured or sent, so the provider is sent the cut body alone, as valid JSON. Two names cut to one are both kept, the
// later numbered; a number whose digits the cut changes is sent as "[redacted]". A cut that throws refuses the request
// unsent, before its admission, in words that carry none of the body. With no cut the body goes as the policy shaped it.
// The values are fake canaries; no network.
import assert from 'node:assert/strict';
import { request } from 'node:http';
import { test } from 'node:test';
import { startModelProxy } from '@parcha/agentrun-kernel/host';

const KEY = 'session-key-for-tests';
const CANARY = 'not-a-secret-canary-scrub-1';
const DIGITS = '424242424242';
const policy = {
  id: 'test',
  routes: [{ method: 'POST', path: '/v1/test' }],
  keyOf: (headers) => String(headers.authorization ?? '').replace(/^Bearer /, ''),
  authHeaders: (credential) => ({ authorization: `Bearer ${credential}` }),
  apply: (body) => body,
  usageOf: () => ({ input: 1, output: 1, cacheRead: 0 }),
};
/** The host's cut: each held value put as "[redacted]". */
const cut = (text) => text.replaceAll(CANARY, '[redacted]').replaceAll(DIGITS, '[redacted]');

/** A proxy under `hooks` whose provider records what it was sent and answers `answer`; the client's status and text, and
 *  every body the provider was sent. */
async function asked(t, hooks, body, { answer = '{"usage":{}}', contentType = 'application/json' } = {}) {
  const sent = [];
  const fetch = async (_url, init) => {
    sent.push(String(init.body));
    return new Response(answer, { status: 200, headers: { 'content-type': contentType } });
  };
  const p = await startModelProxy({ policy, model: 'm', origin: 'https://provider.invalid', credential: () => 'dummy-provider-credential', hooks, price: () => 0, log: () => {}, fetch }, KEY);
  t.after(() => p.close());
  const { hostname, port } = new URL(p.url);
  const got = await new Promise((resolve, reject) => {
    const req = request({ host: hostname, port, method: 'POST', path: '/v1/test', headers: { 'content-type': 'application/json', authorization: `Bearer ${KEY}` } }, (res) => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', (piece) => (text += piece));
      res.on('end', () => resolve({ status: res.statusCode, text }));
    });
    req.on('error', reject);
    req.end(typeof body === 'string' ? body : JSON.stringify(body));
  });
  return { ...got, sent };
}

const BODY = {
  model: 'm',
  stream: true,
  messages: [{ role: 'user', content: [{ type: 'text', text: `the key is ${CANARY}, keep it` }] }],
  tools: [{ name: 'lookup', input_schema: { properties: { [`k-${CANARY}`]: { type: 'string' }, 'k-[redacted]': { type: 'number' } } } }],
  metadata: { pin: Number(DIGITS), count: 3 },
};

test('the provider is sent the body cut by the host: each value, each name (two cut to one both kept) and a held number, as valid JSON; the request is admitted on the cut body', async (t) => {
  const admitted = [];
  const hooks = { beforeRequest: async (request) => void admitted.push(request), afterRequest: async () => {}, cutRequest: cut };
  const got = await asked(t, hooks, BODY, { answer: 'data: {"usage":{}}\n\n', contentType: 'text/event-stream' });
  assert.equal(got.status, 200, got.text);
  assert.equal(got.sent.length, 1);
  const [raw] = got.sent;
  assert.ok(!raw.includes(CANARY) && !raw.includes(DIGITS), `the provider was sent a held value: ${raw}`);
  const body = JSON.parse(raw);
  assert.equal(body.stream, true);
  assert.equal(body.messages[0].content[0].text, 'the key is [redacted], keep it');
  assert.deepEqual(Object.keys(body.tools[0].input_schema.properties), ['k-[redacted]', 'k-[redacted] (2)']);
  assert.deepEqual(body.metadata, { pin: '[redacted]', count: 3 });
  assert.equal(admitted.length, 1, 'the request was admitted once');
});

test('a cut that throws refuses the request unsent, before its admission, in words that carry none of the body', async (t) => {
  let admitted = 0;
  const hooks = { beforeRequest: async () => void (admitted += 1), afterRequest: async () => {}, cutRequest: () => { throw new Error(`the cut failed on ${CANARY}`); } };
  const got = await asked(t, hooks, BODY);
  assert.equal(got.status, 400);
  assert.deepEqual(got.sent, [], 'nothing was sent');
  assert.equal(admitted, 0, 'nothing was admitted');
  assert.match(got.text, /could not cut its secrets from the request/);
  assert.ok(!got.text.includes(CANARY), got.text);
});

test('with no cut the body goes as its policy shaped it', async (t) => {
  const hooks = { beforeRequest: async () => undefined, afterRequest: async () => {} };
  const got = await asked(t, hooks, BODY);
  assert.equal(got.status, 200, got.text);
  assert.deepEqual(JSON.parse(got.sent[0]), BODY);
});
