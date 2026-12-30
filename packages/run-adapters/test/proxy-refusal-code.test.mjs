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
