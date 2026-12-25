// The gateway's refusal of the run's key, on the proxies of Grok and Muse: each program ends in words of its own, so its
// proxy halts the turn in the host's. No binary, no model: the gateway is a scripted origin.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { modelPortFor } from '@parcha/agentrun-kernel';
import { memorySessionStore } from '@parcha/agentrun-kernel/testing';
import { GROK_COMPACTION, GROK_PROXY_ENV, grokProxy, museProxy } from '@parcha/agentrun-harness-acp';
import { fakeAnthropic } from './fake-anthropic.mjs';
import { answerEvents, fakeResponses } from './fake-responses.mjs';

// Every request here comes from this test's own process, never the program's: the peer check is off in this file.
process.env.AGENTRUN_MODEL_PROXY_PEER_CHECK = 'off';

const KEY = `dummy-provider-secret-${'k'.repeat(12)}`;
const SENTENCE = 'The host\'s own sentence for this refusal. (gateway_refusal)';
const refusal = (status, message, type) => ({ status, body: JSON.stringify({ error: { message, type } }) });
const SPENT = refusal(400, `Budget has been exceeded! Current cost: 1.2, Team=team-a Key=${KEY}`, 'budget_exceeded');
// A spent budget is answered 422; 400 is kept for other releases.
const SPENT_422 = { status: 422, body: SPENT.body };
const BLOCKED = refusal(401, `Authentication Error, Key is blocked. Update via \`/key/unblock\` if you are admin. Key=${KEY}`, 'auth_error');
const VENDORS = /Current cost|unblock|team-a|dummy-provider-secret/;
const price = (model, u) => (u.input + u.output * 5) / 1e6;
const fixture = (name) => JSON.parse(readFileSync(new URL(`./fixtures/${name}.json`, import.meta.url), 'utf8'));
const GROK = fixture('grok-requests');
const MUSE = fixture('muse-requests');

/** The program's proxy on a LiteLLM gateway, on a host that keeps the gateway's refusal as data. `step(n)`: the gateway's
 *  plan for its nth request, or nothing for an answer. */
async function started(t, program, step, { asked = true } = {}) {
  let n = 0;
  const grok = program === 'grok';
  const origin = await (grok ? fakeAnthropic : fakeResponses)({ step: () => step(++n) ?? { text: 'done' } });
  t.after(() => origin.close());
  const booking = await modelPortFor(await memorySessionStore().open('s1'), { key: 's1' });
  const halted = [];
  const factory = (grok ? grokProxy : museProxy)({ model: grok ? 'grok-4.7' : 'muse-spark-1.3', provider: { origin: origin.url, credential: () => KEY, gateway: 'litellm' }, price, log: () => {}, ...(grok ? { caller: async () => undefined } : {}) });
  const heard = [];
  // `asked`: whether the run's starter asked for the refusal field, without which the host gives no refusalWords.
  const models = asked ? { ...booking.models, refusalWords: (said) => (said === undefined ? undefined : (heard.push(said), SENTENCE)) } : booking.models;
  const proxy = await factory({ models, tools: ['echo'], halt: (reason) => halted.push(String(reason?.message ?? reason)) });
  t.after(() => proxy.close());
  const key = grok ? proxy.env[GROK_PROXY_ENV.key] : proxy.env.META_API_KEY;
  const url = grok ? `${proxy.env[GROK_PROXY_ENV.url]}/messages` : `${proxy.baseUrl}/responses`;
  const headers = grok
    ? Object.fromEntries(Object.entries(GROK.turn.headers).map(([k, v]) => [k, v.replace('<key>', key).replace('<model>', 'grok-4.7')]))
    : { ...MUSE.mainFirst.headers, authorization: `Bearer ${key}` };
  const turn = grok ? { ...GROK.turn.body, model: 'grok-4.7' } : MUSE.mainFirst.body;
  const post = (body = turn) => fetch(url, { method: 'POST', headers, body: JSON.stringify(body) }).then(async (r) => ({ status: r.status, text: await r.text() }));
  return { origin, booking, halted, heard, post, turn };
}

for (const program of ['grok', 'muse']) {
  for (const [name, refused] of [['a spent key', SPENT], ['a spent key answered 422', SPENT_422], ['a blocked key', BLOCKED]]) {
    test(`${program}, ${name}: the turn halts in the host's words, the gateway is asked nothing more, and only the finished answer is counted`, async (t) => {
      const { origin, booking, halted, post } = await started(t, program, (n) => (n === 2 ? { refusal: refused } : undefined));
      assert.equal((await post()).status, 200);
      const spent = booking.spentUsd();
      assert.equal(spent, price('', { input: 1000, output: 100 }));
      const answer = await post();
      assert.deepEqual(halted, [SENTENCE]);
      assert.ok(answer.text.includes('gateway_refusal'), answer.text);
      assert.doesNotMatch(answer.text, VENDORS);
      const again = await post();
      assert.notEqual(again.status, 200);
      assert.match(again.text, /the gateway refused the run's key/);
      assert.equal(origin.requests.length, 2);
      assert.deepEqual(halted, [SENTENCE], 'said once');
      assert.equal(booking.spentUsd(), spent);
    });

    test(`${program}, ${name}: a request that does not stream never reaches the gateway, so no refusal of it goes unheard`, async (t) => {
      const { origin, booking, post, turn } = await started(t, program, () => ({ refusal: refused }));
      assert.equal((await post({ ...turn, stream: false })).status, 403);
      assert.equal(origin.requests.length, 0);
      assert.equal(booking.spentUsd() ?? 0, 0);
    });
  }

  test(`${program}: on a run whose starter did not ask for the refusal field, a refused key halts nothing and is answered as before`, async (t) => {
    for (const refused of [SPENT, SPENT_422, BLOCKED]) {
      const { origin, halted, post } = await started(t, program, () => ({ refusal: refused }), { asked: false });
      for (const _ of [1, 2]) assert.deepEqual(await post(), { status: refused.status, text: refused.body.replace(KEY, '[redacted]') });
      assert.equal(origin.requests.length, 2);
      assert.deepEqual(halted, []);
    }
  });

  test(`${program}: any other refusal, and these words on another status, halt nothing and are asked again`, async (t) => {
    const others = [
      refusal(400, 'max_tokens is too large', 'invalid_request_error'),
      refusal(422, 'max_tokens is too large', 'invalid_request_error'),
      refusal(422, 'litellm.UnprocessableEntityError: Budget has been exceeded for this organization', 'invalid_request_error'),
      refusal(401, 'Invalid proxy server token passed', 'auth_error'),
      refusal(429, 'Budget has been exceeded! Current cost: 3', 'budget_exceeded'),
      refusal(500, 'Budget has been exceeded', 'budget_exceeded'),
      { status: 401, body: SPENT.body },
      { status: 400, body: BLOCKED.body },
    ];
    const { origin, halted, post } = await started(t, program, (n) => ({ refusal: others[n - 1] }));
    for (const _ of others) await post();
    assert.equal(origin.requests.length, others.length);
    assert.deepEqual(halted, []);
  });
}

/** Grok's summary of a conversation near its model's window: a request of the session's that is no answer of the turn. */
const summaryOf = ({ tools: _, tool_choice: __, ...turn }) => ({ ...turn, temperature: 1, max_tokens: 500_000, system: [{ type: 'text', text: `${GROK_COMPACTION} You MUST follow the instructions.` }], messages: [{ role: 'user', content: [{ type: 'text', text: 'the transcript' }] }] });

for (const refused of [SPENT, SPENT_422]) {
  test(`grok: once the turn is halted at ${refused.status}, a helper that asks is refused here and the gateway sees nothing of it`, async (t) => {
    const { origin, halted, post, turn } = await started(t, 'grok', (n) => (n === 1 ? { refusal: refused } : undefined));
    await post();
    assert.deepEqual(halted, [SENTENCE]);
    const helper = await post(summaryOf(turn));
    assert.match(helper.text, /the gateway refused the run's key/);
    assert.equal(origin.requests.length, 1);
  });
}

for (const refused of [SPENT, SPENT_422]) {
  test(`grok: a helper refused ${refused.status} first halts the turn in the host's words, and the turn's next own request is not sent`, async (t) => {
    const { origin, halted, post, turn } = await started(t, 'grok', () => ({ refusal: refused }));
    const helper = await post(summaryOf(turn));
    assert.ok(helper.text.includes('gateway_refusal'), helper.text);
    assert.doesNotMatch(helper.text, VENDORS);
    assert.deepEqual(halted, [SENTENCE]);
    assert.match((await post()).text, /the gateway refused the run's key/);
    assert.equal(origin.requests.length, 1);
  });
}

test('grok: a helper\'s 429, 5xx, any other 400 or 401, and these words on another status, are answered as before and halt nothing', async (t) => {
  const others = [
    refusal(400, 'max_tokens is too large', 'invalid_request_error'),
    refusal(422, 'max_tokens is too large', 'invalid_request_error'),
    refusal(422, 'litellm.UnprocessableEntityError: Budget has been exceeded for this organization', 'invalid_request_error'),
    refusal(401, 'Invalid proxy server token passed', 'auth_error'),
    refusal(429, 'Budget has been exceeded! Current cost: 3', 'budget_exceeded'),
    refusal(500, 'Budget has been exceeded', 'budget_exceeded'),
    { status: 401, body: SPENT.body },
    { status: 400, body: BLOCKED.body },
  ];
  const { origin, halted, heard, post, turn } = await started(t, 'grok', (n) => ({ refusal: others[n - 1] }));
  for (const each of others) {
    const answer = await post(summaryOf(turn));
    assert.equal(answer.status, each.status);
    assert.ok(!answer.text.includes(SENTENCE), answer.text);
  }
  assert.equal(origin.requests.length, others.length);
  assert.deepEqual(halted, []);
  assert.deepEqual(heard, []);
});
