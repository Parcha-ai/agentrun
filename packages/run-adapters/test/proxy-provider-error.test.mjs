// A provider's error answer to a paid request is told to the host (ModelProxyOptions.providerError) once the proxy has
// read it: its status, the provider's own words and its error's type, the words cut of the credential and passed through
// the host's redactor as the harness was sent them. Told once per request, after the client has its answer, also when
// the answer says no words (an empty body, a page, an error with no message: its words are then empty); never for an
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
async function ask(t, status, text, { redact, providerError, method = 'POST', path = '/v1/test', failedAnswer } = {}) {
  const errors = [];
  let booked;
  const done = new Promise((resolve) => (booked = resolve));
  const hooks = { beforeRequest: async () => undefined, afterRequest: async (_usage, _ticket, ended) => booked(ended) };
  const fetch = async () => new Response(text, { status, headers: { 'content-type': 'application/json' } });
  const p = await startModelProxy({
    policy: failedAnswer ? { ...policy, refusedStatus: 402, failedAnswer } : policy, model: 'm', origin: 'https://provider.invalid', credential: () => CREDENTIAL, hooks, price: () => 0, log: () => {}, fetch,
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

test("the words told are cut of the credential and passed through the host's redactor, as the harness was sent them, and so is the error's type; a body with no error object is told by its first words", async (t) => {
  const echoed = JSON.stringify({ type: 'error', error: { type: 'authentication_error', message: `invalid x-api-key ${CREDENTIAL} for org tok-ORG-123` } });
  const { errors } = await ask(t, 401, echoed, { redact: (text) => text.replaceAll('tok-ORG-123', '[org]') });
  assert.equal(errors.length, 1);
  assert.equal(errors[0].status, 401);
  assert.equal(errors[0].type, 'authentication_error');
  assert.ok(!errors[0].words.includes(CREDENTIAL) && !errors[0].words.includes('tok-ORG-123'), errors[0].words);
  assert.match(errors[0].words, /^invalid x-api-key \[redacted\] for org \[org\]$/);
  const plain = await ask(t, 403, 'Forbidden: this key may not call the model.');
  assert.deepEqual(plain.errors, [{ status: 403, words: 'Forbidden: this key may not call the model.' }]);
  // The error's type is cut as its words are: a provider that echoes the key back as its error's code hands the host no key.
  const coded = await ask(t, 401, JSON.stringify({ error: { message: 'no such key', code: CREDENTIAL } }), { redact: (text) => text.replaceAll('tok-ORG-123', '[org]') });
  assert.deepEqual(coded.errors, [{ status: 401, words: 'no such key', type: '[redacted]' }]);
});

test("an error answer that says no words is told all the same, by its status, its words empty: an empty body, a page, a JSON error with no message (its type kept)", async (t) => {
  assert.deepEqual((await ask(t, 401, '')).errors, [{ status: 401, words: '' }]);
  assert.deepEqual((await ask(t, 401, '<html><body><h1>401 Authorization Required</h1></body></html>')).errors, [{ status: 401, words: '' }], "a page's markup is never the provider's words");
  assert.deepEqual((await ask(t, 401, '{"type":"error","error":{"type":"authentication_error"}}')).errors, [{ status: 401, words: '', type: 'authentication_error' }]);
  assert.deepEqual((await ask(t, 429, '{"error":{"code":"insufficient_quota"}}')).errors, [{ status: 429, words: '', type: 'insufficient_quota' }]);
  assert.deepEqual((await ask(t, 401, '{"error":{"message":"  ","type":"authentication_error"}}')).errors, [{ status: 401, words: '', type: 'authentication_error' }], 'a message of spaces alone says no words');
  const bare = await ask(t, 401, '');
  assert.equal(bare.got.status, 401);
  assert.deepEqual(bare.ended, { end: 'nothing', label: 'status' }, 'booked as any error answer is, at nothing');
});

test("nothing is told for an answer with a 2xx status, a gateway's 504, or a free route's error; a host callback that throws loses neither the answer nor its booking", async (t) => {
  assert.deepEqual((await ask(t, 200, '{"usage":{}}')).errors, []);
  assert.deepEqual((await ask(t, 504, '{"error":{"message":"upstream timed out"}}')).errors, []);
  assert.deepEqual((await ask(t, 401, '{"error":{"message":"no"}}', { method: 'GET', path: '/v1/models' })).errors, []);
  const thrown = await ask(t, 400, '{"error":{"message":"bad"}}', { providerError: () => { throw new Error('the host failed'); } });
  assert.equal(thrown.got.status, 400);
  assert.deepEqual(thrown.ended, { end: 'nothing', label: 'status' });
});

test("where the client is told the policy's words in place of a failed answer, the host is told the provider's own, and it is booked as ever", async (t) => {
  const failedAnswer = () => 'OUR_WORDS';
  const told = { status: 402, text: JSON.stringify({ error: { message: 'OUR_WORDS', type: 'agentrun_proxy' } }) };
  for (const status of [400, 429, 500]) {
    const said = JSON.stringify({ error: { message: `the provider is over its limit, ${CREDENTIAL}`, type: 'server_error' } });
    const { got, errors, ended } = await ask(t, status, said, { failedAnswer });
    assert.deepEqual(got, told, `${status}`);
    assert.deepEqual(errors.map(({ status: was, type }) => [was, type]), [[status, 'server_error']]);
    assert.match(errors[0].words, /^the provider is over its limit/);
    assert.ok(!errors[0].words.includes(CREDENTIAL), 'cut of the credential');
    assert.deepEqual(ended, { end: 'nothing', label: 'status' });
  }
  // An error body that breaks off part way: still an error answer of that status, with no words to tell.
  const half = new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode('{"error":{"mess')); }, pull(c) { c.error(new Error('broken off')); } });
  const cut = await ask(t, 500, half, { failedAnswer });
  assert.deepEqual([cut.got, cut.errors, cut.ended], [told, [{ status: 500, words: '' }], { end: 'nothing', label: 'status' }]);
});
