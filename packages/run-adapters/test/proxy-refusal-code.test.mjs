// The model proxy's refusal of a request its admission refused carries the refusal's code beside its words when the run's
// spend cap refused it (`code: "spend_cap_reached"`), read from the admission error's fields alone: the cap's own error
// (CapRefused.code), or the runner's stop for the cap's verdict (HarnessRunError.refusal, from Refusal.code). An error
// whose words merely begin with the cap's code carries none: a reader (the run's Timeline) tells the cap's refusal by
// the body's fields, never by its words. No network: the provider is never reached.
import assert from 'node:assert/strict';
import { request } from 'node:http';
import { test } from 'node:test';
import * as host from '@parcha/agentrun-kernel/host';
import * as kernel from '@parcha/agentrun-kernel';

const { startModelProxy } = host;
const KEY = 'session-key-for-tests';
const WORDS = 'spend_cap_reached (out of budget): Not sent: the next step needs at least $0.02, and this run\'s cap is $0.01.';
const policy = {
  id: 'test',
  routes: [{ method: 'POST', path: '/v1/test' }],
  keyOf: (headers) => String(headers.authorization ?? '').replace(/^Bearer /, ''),
  authHeaders: (credential) => ({ authorization: `Bearer ${credential}` }),
  apply: (body) => ({ ...body, model: 'session-model' }),
  usageOf: () => undefined,
};

/** The proxy's answer to one request whose admission throws `error`: its status and its JSON body. */
async function refusedWith(t, error) {
  const fetch = async () => { throw new Error('the provider was reached'); };
  const p = await startModelProxy({
    policy, model: 'session-model', origin: 'https://provider.invalid', credential: () => 'provider-secret', price: () => 0, log: () => {},
    hooks: { beforeRequest: async () => { throw error; }, afterRequest: async () => {} }, fetch,
  }, KEY);
  t.after(() => p.close());
  return new Promise((resolve, reject) => {
    const { hostname, port } = new URL(p.url);
    const req = request({ host: hostname, port, method: 'POST', path: '/v1/test', headers: { 'content-type': 'application/json', authorization: `Bearer ${KEY}` } }, (res) => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => { text += chunk; });
      res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(text) }));
    });
    req.on('error', reject);
    req.end('{}');
  });
}

test("the cap's own refusal (its code) and the runner's stop for the cap's verdict (its refusal) carry spend_cap_reached in the body", async (t) => {
  const own = await refusedWith(t, Object.assign(new Error(WORDS), { code: 'spend_cap_reached' }));
  assert.deepEqual([own.body.error.type, own.body.error.code], ['agentrun_proxy', 'spend_cap_reached'], JSON.stringify(own));
  const stopped = await refusedWith(t, new kernel.HarnessRunError('refused', 0, 0, { message: WORDS, refusal: 'spend_cap_reached' }));
  assert.deepEqual([stopped.body.error.type, stopped.body.error.code], ['agentrun_proxy', 'spend_cap_reached'], JSON.stringify(stopped));
  assert.match(stopped.body.error.message, /^refused before it was sent: spend_cap_reached/, 'its words as before');
});

test("a cap's refusal ends in CAP_FINAL whatever its words hold, a stop for good's in a provider's words too; any other refusal does not", async (t) => {
  const { CAP_FINAL } = await import('@parcha/agentrun-kernel/kernel/cap');
  const stop = 'Daytona could not start a sandbox computer: the run\'s folder could not be kept on its disk: Archil answered with an error (HTTP 503). Try again in a minute.';
  const stopped = await refusedWith(t, new kernel.HarnessRunError('refused', 0, 0, { message: stop, refusal: 'spend_cap_reached' }));
  assert.equal(stopped.body.error.message, `refused before it was sent: ${stop}${CAP_FINAL}`);
  assert.equal(CAP_FINAL, ' (spend_cap_reached: the run is out of budget, so this request is not asked again)');
  const own = await refusedWith(t, Object.assign(new Error(WORDS), { code: 'spend_cap_reached' }));
  assert.equal(own.body.error.message, `refused before it was sent: ${WORDS}${CAP_FINAL}`);
  const other = await refusedWith(t, new kernel.HarnessRunError('refused', 0, 0, { message: stop }));
  assert.equal(other.body.error.message, `refused before it was sent: ${stop}`, 'no cap code in its fields: its words as they are');
});

test("a refusal whose words begin with the cap's code but whose fields say nothing of it carries no code", async (t) => {
  const worded = await refusedWith(t, new kernel.HarnessRunError('refused', 0, 0, { message: WORDS }));
  assert.equal(worded.body.error.type, 'agentrun_proxy');
  assert.equal('code' in worded.body.error, false, `matched by fields, never by words: ${JSON.stringify(worded)}`);
  const other = await refusedWith(t, Object.assign(new Error('the turn cap was reached'), { code: 'HARNESS_NODE_NOT_DELIVERED' }));
  assert.equal('code' in other.body.error, false, `another error's code is not the refusal's: ${JSON.stringify(other)}`);
});

/** The proxy's answer, status and text, to `body` on a policy that answers the turn's own request refused for the cap
 *  (`capRefusalAnswer`), its admission throwing `error`. */
async function answeredWith(t, error, body, answer = (refusal, asked) => ({ contentType: 'text/plain', body: `${asked.path} | ${refusal.message} | ${refusal.figures?.leastCapUsd}` })) {
  const turnPolicy = { ...policy, answers: (b) => b.turn === true, capRefusalAnswer: answer };
  const p = await startModelProxy({
    policy: turnPolicy, model: 'session-model', origin: 'https://provider.invalid', credential: () => 'provider-secret', price: () => 0, log: () => {},
    hooks: { beforeRequest: async () => { throw error; }, afterRequest: async () => {} }, fetch: async () => { throw new Error('the provider was reached'); },
  }, KEY);
  t.after(() => p.close());
  return new Promise((resolve, reject) => {
    const { hostname, port } = new URL(p.url);
    const req = request({ host: hostname, port, method: 'POST', path: '/v1/test', headers: { 'content-type': 'application/json', authorization: `Bearer ${KEY}` } }, (res) => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => { text += chunk; });
      res.on('end', () => resolve({ status: res.statusCode, type: res.headers['content-type'], text }));
    });
    req.on('error', reject);
    req.end(JSON.stringify(body));
  });
}

test("a turn's own request the cap refused is answered as its policy says (capRefusalAnswer), with the refusal's words and figures; a side call, another refusal, or a policy that gives none is refused as before", async (t) => {
  const figures = { spentUsd: 0.44, needsUsd: 0.63, leastCapUsd: 1.07 };
  const capped = () => Object.assign(new Error(WORDS), { code: 'spend_cap_reached', figures });
  const turn = await answeredWith(t, capped(), { turn: true });
  assert.deepEqual(turn, { status: 200, type: 'text/plain', text: `/v1/test | ${WORDS} | 1.07` }, 'the policy\'s answer, at 200, never sent and never booked');
  const side = await answeredWith(t, capped(), { turn: false });
  assert.equal(side.status, 400, `a side call is refused as before: ${side.text}`);
  assert.equal(JSON.parse(side.text).error.code, 'spend_cap_reached');
  const other = await answeredWith(t, new Error('refused: the turn cap was reached'), { turn: true });
  assert.equal(other.status, 400, `a refusal that is not the cap's is refused as before: ${other.text}`);
  const none = await answeredWith(t, capped(), { turn: true }, () => undefined);
  assert.equal(none.status, 400, `a policy that gives no answer leaves the refusal: ${none.text}`);
  const unfigured = await answeredWith(t, Object.assign(new Error(WORDS), { code: 'spend_cap_reached', figures: { leastCapUsd: 'x' } }), { turn: true });
  assert.equal(unfigured.text, `/v1/test | ${WORDS} | undefined`, 'figures that are not numbers are left out');
});

test("a pane policy knows when the refusal quotes host amounts and still gets the server figures", async t => {
  const figures = { spentUsd: 0, needsUsd: 0.01, leastCapUsd: 0.01 };
  const error = Object.assign(new Error(WORDS), { code: 'spend_cap_reached', figures, hostAmounts: true });
  const answer = await answeredWith(t, error, { turn: true }, refusal => ({ contentType: 'application/json', body: JSON.stringify(refusal) }));
  assert.deepEqual(JSON.parse(answer.text), { message: WORDS, figures, hostAmounts: true });
});

async function providerReply(t, status, text, { stream = false, finalError, planRefused, keySpent, redact } = {}) {
  const reports = [];
  const records = [];
  const p = await startModelProxy({
    policy: { ...policy, finalError }, model: 'session-model', origin: 'https://provider.invalid',
    credential: () => 'provider-secret', price: () => 0, log: () => {}, planRefused, redact,
    providerError: report => reports.push(report),
    hooks: { beforeRequest: async () => {}, afterRequest: async (_, ticket, ended) => records.push(ended), keySpent },
    fetch: async () => new Response(text, { status, headers: { 'content-type': stream ? 'text/event-stream' : 'application/json' } }),
  }, KEY);
  t.after(() => p.close());
  const reply = await fetch(new URL('/v1/test', p.url), {
    method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${KEY}` }, body: '{"model":"session-model"}',
  });
  return { status: reply.status, text: await reply.text(), reports, records };
}

const message = 'Check input "user_id": "abc"';
const failure = (mark) => ({
  user_id: mark ?? 'sample-user', user: mark ?? 4567, request_id: 'req_sample',
  error: {
    message, type: 'input_error', code: 123, param: 'input', account_id: mark ?? 'sample-account', org_id: mark ?? 7654,
    metadata: { organization_id: mark ?? 'sample-org', organization: mark ?? 'example', details: [
      { project_id: mark ?? 'sample-project', api_key_id: mark ?? 9876 }, { user: false, organization: null, account_id: {}, org_id: ['sample'] },
    ] },
  },
});

for (const status of [400, 403, 429]) {
  test(`a ${status} keeps the provider's diagnostics and cuts account fields from the reply and recorded words`, async t => {
    const seen = [];
    const reply = await providerReply(t, status, JSON.stringify(failure()), { redact: text => { seen.push(text); return text; } });
    assert.equal(reply.status, status);
    assert.deepEqual(reply.reports, [{ status, words: message, type: 'input_error' }]);
    assert.deepEqual(JSON.parse(reply.text), failure('[redacted]'));
    assert.doesNotMatch(seen.join(''), /sample-user|sample-org|9876/);
  });
}

test('an error event cuts account fields and records the provider message', async t => {
  const event = body => `id: {"user_id":"request"}\r\nevent: error\r\ndata: ${JSON.stringify(body)}\r\n\r\n`;
  const reply = await providerReply(t, 200, event(failure()), { stream: true });
  assert.equal(reply.status, 200);
  assert.equal(reply.records[0].reason, message);
  assert.equal(reply.text, event(failure('[redacted]')));
});

test('a healthy event keeps account-shaped model text byte for byte', async t => {
  const event = 'data: {"type":"delta", "user_id": "abc", "text":"hello"}\n\n';
  assert.equal((await providerReply(t, 200, event, { stream: true })).text, event);
});

test('a broken JSON reply and its recorded words cut the same account values', async t => {
  for (const body of ['provider-secret "user_id": "abc"', '{"message":"provider-secret","user_id":', '{"user_id":"abc","message":"provider-secret"']) {
    const reply = await providerReply(t, 403, body);
    const expected = body.replace('provider-secret', '[redacted]');
    assert.equal(reply.text, body.startsWith('{') ? expected.replace('"abc"', '"[redacted]"') : expected);
    assert.equal(reply.reports[0].words, reply.text);
  }
});

test('the proxy reads a spent key and a plan limit from provider errors with account fields', async t => {
  const spent = [];
  const key = await providerReply(t, 403, JSON.stringify({ user_id: 'sample', error: { type: 'budget_exceeded', message: 'spent' } }), {
    keySpent: words => spent.push(words),
  });
  assert.deepEqual(spent, ['spent']);
  assert.equal(JSON.parse(key.text).error.code, 'model_key_spent');
  const body = JSON.stringify({ error: { type: 'limit', metadata: { user_id: 'sample' } } });
  const plan = await providerReply(t, 429, body, {
    finalError: (status, raw) => status === 429 && raw === body ? { message: 'limit', code: 'plan_limit', planLimit: { status: 'rejected' } } : undefined,
    planRefused: refusal => refusal.why,
  });
  assert.equal(JSON.parse(plan.text).error.message, 'plan_limit');
});

test('a cut-off account value leaves the blank line and the following event intact', async () => {
  const { errorCut, REDACT_WINDOW } = await import('../dist/host/proxy.js');
  const next = 'data: {"type":"delta","user_id":"abc"}\n\n';
  for (const value of ['abc', 'x'.repeat(REDACT_WINDOW + 1)]) {
    const input = 'event: error\ndata: {"user_id":"' + value + '\n\n' + next;
    for (const pieces of [[input], [...input]]) {
      const relay = errorCut('events', [], undefined, assert.fail);
      assert.equal(pieces.map(piece => relay.push(piece)).join(''), 'event: error\ndata: {"user_id":"[redacted]"\n\n' + next);
      assert.equal(relay.end(), '');
    }
  }
});

for (const mode of ['error', 'events']) {
  const wrap = body => mode === 'events' ? 'event: error\ndata: ' + body + '\n\n' : body;
  async function checkPieces(input, expected) {
    const { errorCut } = await import('../dist/host/proxy.js');
    const text = wrap(input);
    const check = pieces => {
      const relay = errorCut(mode, [], undefined, assert.fail);
      assert.equal(pieces.map(piece => relay.push(piece)).join('') + relay.end(), wrap(expected));
    };
    check([text]);
    for (let i = 1; i < text.length; i++) check([text.slice(0, i), text.slice(i)]);
    check([...text]);
  }

  test(mode + ' keeps escaped quotes in field names and quoted account text in messages', async () => {
    const body = JSON.stringify({ 'source"user_id': 'keep', 'source\\"user_id': 42, message: '"user_id":"abc"', user_id: 'cut' });
    await checkPieces(body, body.replace('"cut"', '"[redacted]"'));
  });

  test(mode + ' cuts an account field whose opening quote follows two backslashes', async () => {
    await checkPieces('{\\\\"user_id":"abc"}', '{\\\\"user_id":"[redacted]"}');
  });
}
