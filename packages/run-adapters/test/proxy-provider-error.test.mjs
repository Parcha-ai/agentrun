// A provider's error answer to a paid request is told to the host (ModelProxyOptions.providerError) once the proxy has
// read it: its status, the provider's own words and its error's type, the words cut of the credential and passed through
// the host's redactor as the harness was sent them. Told once per request, after the client has its answer; never for an
// answer with a 2xx status, a gateway's 504, or a free route; a host callback that throws loses neither the answer nor
// its booking. No network.
import assert from 'node:assert/strict';
import { request } from 'node:http';
import { test } from 'node:test';
import { startModelProxy } from '@parcha/agentrun-kernel/host';

const KEY = 'session-key-for-tests';
const CREDENTIAL = `dummy-provider-secret-${'k'.repeat(12)}`;
const policy = {
  id: 'test',
  routes: [{ method: 'POST', path: '/v1/test' }, { method: 'GET', path: '/v1/models', free: true }],
  keyOf: (headers) => String(headers.authorization ?? '').replace(/^Bearer /, ''),
  authHeaders: (credential) => ({ authorization: `Bearer ${credential}` }),
  apply: (body) => body,
  usageOf: () => ({ input: 1, output: 1, cacheRead: 0 }),
};

/** One request through a proxy whose provider answers `status` with `text`; what the client read, what the host was
 *  told (`errors`) and how the request was booked (`ended`). `providerError`: the host's callback (default: kept). */
async function ask(t, status, text, { redact, providerError, method = 'POST', path = '/v1/test' } = {}) {
  const errors = [];
  let booked;
  const done = new Promise((resolve) => (booked = resolve));
  const hooks = { beforeRequest: async () => undefined, afterRequest: async (_usage, _ticket, ended) => booked(ended) };
  const fetch = async () => new Response(text, { status, headers: { 'content-type': 'application/json' } });
  const p = await startModelProxy({
    policy, model: 'm', origin: 'https://provider.invalid', credential: () => CREDENTIAL, hooks, price: () => 0, log: () => {}, fetch,
    providerError: providerError ?? ((error) => errors.push(error)),
    ...(redact ? { redact } : {}),
  }, KEY);
  t.after(() => p.close());
  const { hostname, port } = new URL(p.url);
  const got = await new Promise((resolve, reject) => {
    const req = request({ host: hostname, port, method, path, headers: { 'content-type': 'application/json', authorization: `Bearer ${KEY}` } }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (piece) => (body += piece));
      res.on('end', () => resolve({ status: res.statusCode, text: body }));
    });
    req.on('error', reject);
    req.end(method === 'POST' ? JSON.stringify({ model: 'm' }) : undefined);
  });
  const ended = method === 'POST' ? await done : undefined;
  return { got, errors, ended };
}

test("a provider's error answer is told to the host once: its status, its own words and its error's type (Anthropic's no-credit 400, an OpenAI quota 429)", async (t) => {
  const credit = JSON.stringify({ type: 'error', error: { type: 'invalid_request_error', message: 'Your credit balance is too low to access the Anthropic API. Please go to Plans & Billing to upgrade or purchase credits.' }, request_id: 'req_1' });
  const anthropic = await ask(t, 400, credit);
  assert.equal(anthropic.got.status, 400);
  assert.deepEqual(anthropic.errors, [{ status: 400, words: 'Your credit balance is too low to access the Anthropic API. Please go to Plans & Billing to upgrade or purchase credits.', type: 'invalid_request_error' }]);
  assert.deepEqual(anthropic.ended, { end: 'nothing', label: 'status' }, 'booked as any error answer is, at nothing');
  const quota = JSON.stringify({ error: { message: 'You exceeded your current quota.', type: 'insufficient_quota', code: 'insufficient_quota' } });
  assert.deepEqual((await ask(t, 429, quota)).errors, [{ status: 429, words: 'You exceeded your current quota.', type: 'insufficient_quota' }]);
});

test("the words told are cut of the credential and passed through the host's redactor, as the harness was sent them; a body with no error object is told by its first words", async (t) => {
  const echoed = JSON.stringify({ type: 'error', error: { type: 'authentication_error', message: `invalid x-api-key ${CREDENTIAL} for org tok-ORG-123` } });
  const { errors } = await ask(t, 401, echoed, { redact: (text) => text.replaceAll('tok-ORG-123', '[org]') });
  assert.equal(errors.length, 1);
  assert.equal(errors[0].status, 401);
  assert.equal(errors[0].type, 'authentication_error');
  assert.ok(!errors[0].words.includes(CREDENTIAL) && !errors[0].words.includes('tok-ORG-123'), errors[0].words);
  assert.match(errors[0].words, /^invalid x-api-key \[redacted\] for org \[org\]$/);
  const plain = await ask(t, 403, 'Forbidden: this key may not call the model.');
  assert.deepEqual(plain.errors, [{ status: 403, words: 'Forbidden: this key may not call the model.' }]);
});

test("nothing is told for an answer with a 2xx status, a gateway's 504, or a free route's error; a host callback that throws loses neither the answer nor its booking", async (t) => {
  assert.deepEqual((await ask(t, 200, '{"usage":{}}')).errors, []);
  assert.deepEqual((await ask(t, 504, '{"error":{"message":"upstream timed out"}}')).errors, []);
  assert.deepEqual((await ask(t, 401, '{"error":{"message":"no"}}', { method: 'GET', path: '/v1/models' })).errors, []);
  const thrown = await ask(t, 400, '{"error":{"message":"bad"}}', { providerError: () => { throw new Error('the host failed'); } });
  assert.equal(thrown.got.status, 400);
  assert.deepEqual(thrown.ended, { end: 'nothing', label: 'status' });
});
