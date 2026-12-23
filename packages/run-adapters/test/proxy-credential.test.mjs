// A host whose provider credential renews (a person's sign-in) hears from the model proxy when the provider answered 401
// to the credential a request carried (ModelProxyOptions.credentialRefused), and only then; and a credential its host says
// is gone (CredentialUnavailable) refuses the request in the host's words, with no request sent. No network: the provider
// is a fake fetch.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import * as host from '@parcha/agentrun-kernel/host';

const { startModelProxy, CredentialUnavailable } = host;
const KEY = 'session-key-for-tests';
const policy = {
  id: 'test',
  routes: [{ method: 'POST', path: '/v1/test' }],
  keyOf: (headers) => String(headers.authorization ?? '').replace(/^Bearer /, ''),
  authHeaders: (credential) => ({ authorization: `Bearer ${credential}` }),
  apply: (body) => ({ ...body, model: 'session-model' }),
  usageOf: () => undefined,
};

/** A proxy over a provider that answers each request with the next of `statuses`, and what it was told and sent. */
async function proxyOver(t, statuses, credential, renewed = () => {}) {
  const seen = { sent: [], refused: [], final: [], admitted: 0, statuses: [] };
  let turn = 0;
  const fetch = async (_url, init) => {
    seen.sent.push(new Headers(init.headers).get('authorization'));
    const status = statuses[turn++] ?? 200;
    // As a provider echoes the credential it refuses.
    return Response.json(status === 200 ? { ok: true } : { error: { message: `bad ${seen.sent.join(' and ')}` } }, { status });
  };
  const p = await startModelProxy({
    policy, model: 'session-model', origin: 'https://provider.invalid', credential, price: () => 0, log: () => {},
    hooks: { beforeRequest: async () => (seen.admitted++, {}), afterRequest: async () => {} }, fetch,
    onFinal: (message, code) => void seen.final.push([message, code]),
    onResponse: ({ status }) => void seen.statuses.push(status),
    credentialRefused: (sent, refusal) => {
      seen.refused.push(sent);
      return renewed(sent, refusal);
    },
  }, KEY);
  t.after(() => p.close());
  const ask = async () => {
    const res = await globalThis.fetch(`${p.url}/v1/test`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${KEY}` }, body: '{}' });
    return { status: res.status, body: await res.json() };
  };
  return { seen, ask };
}

test('a 401 tells the host the credential that request carried; any other answer tells it nothing', async (t) => {
  const tokens = ['fake-first', 'fake-second'];
  let at = 0;
  const { seen, ask } = await proxyOver(t, [200, 401, 200], () => tokens[Math.min(at++, tokens.length - 1)]);
  assert.equal((await ask()).status, 200);
  assert.deepEqual(seen.refused, []);
  assert.equal((await ask()).status, 401, 'the 401 reaches the client as the provider said it');
  assert.deepEqual(seen.refused, ['fake-second']);
  assert.equal((await ask()).status, 200);
  assert.deepEqual(seen.refused, ['fake-second'], 'told once, for the request refused');
});

test("a credential its host says is gone refuses the request in the host's words, with no request sent", async (t) => {
  const words = 'This example sign-in expired: sign in again.';
  const { seen, ask } = await proxyOver(t, [], () => { throw new CredentialUnavailable(words); });
  const refused = await ask();
  assert.equal(refused.body.error.message, words);
  assert.equal(refused.body.error.code, 'credential_unavailable');
  assert.ok(refused.status >= 400 && refused.status < 500, `a refusal the client does not retry: ${refused.status}`);
  assert.deepEqual(seen.sent, [], 'the provider was never reached');
});

test('a host that answers a refused credential with another has that same request sent once more on it, under its one admission', async (t) => {
  const { seen, ask } = await proxyOver(t, [401, 200], () => 'fake-first', () => 'fake-second');
  assert.equal((await ask()).status, 200, 'the client hears nothing of the 401');
  assert.deepEqual(seen.sent, ['Bearer fake-first', 'Bearer fake-second']);
  assert.deepEqual(seen.refused, ['fake-first']);
  assert.equal(seen.admitted, 1);
  assert.deepEqual(seen.statuses, [401, 200]);
  assert.deepEqual(seen.final, []);
});

test('the second credential refused too is told as such and never sent a third time; the client reads the 401 with both cut from it', async (t) => {
  const again = [];
  const { seen, ask } = await proxyOver(t, [401, 401], () => 'fake-first-credential', (sent, refusal) => (again.push(refusal.again), 'fake-second-credential'));
  const refused = await ask();
  assert.equal(refused.status, 401);
  assert.deepEqual(seen.refused, ['fake-first-credential', 'fake-second-credential']);
  assert.deepEqual(again, [false, true]);
  assert.equal(seen.sent.length, 2);
  assert.doesNotMatch(JSON.stringify(refused.body), /fake-(first|second)-credential/);
});

test("a credential gone for good that ends the turn is the answer in the host's words, and the harness is told: read for a request, refused at first or refused again", async (t) => {
  const words = 'example_code: this example sign-in is gone.';
  const gone = () => { throw new CredentialUnavailable(words, { endsTurn: true }); };
  for (const [statuses, credential, renewed, sent] of [
    [[], gone, undefined, 0],
    [[401], () => 'fake-first', gone, 1],
    [[401, 401], () => 'fake-first', (_sent, { again }) => (again ? gone() : 'fake-second'), 2],
  ]) {
    const { seen, ask } = await proxyOver(t, statuses, credential, renewed);
    const refused = await ask();
    assert.deepEqual([refused.body.error.message, refused.body.error.code], [words, 'credential_unavailable']);
    assert.equal(refused.status, 400, 'a refusal the client does not retry');
    assert.deepEqual(seen.final, [[words, 'credential_unavailable']]);
    assert.equal(seen.sent.length, sent);
  }
});

test('a host that can give no other credential, with nothing said of the turn, leaves the 401 to the client and ends nothing', async (t) => {
  const { seen, ask } = await proxyOver(t, [401], () => 'fake-first', () => { throw new CredentialUnavailable('Sign in again.'); });
  assert.equal((await ask()).status, 401);
  assert.deepEqual(seen.final, []);
  assert.equal(seen.sent.length, 1);
});
