// The model gateway's refusal of the request's own key (a spent budget, a blocked team or key): a host that gives
// ModelProxyHooks.keySpent is told the gateway's words and its client is answered them as final; every other error answer,
// and every answer to a host that gives no keySpent, passes as before. No network.
import assert from 'node:assert/strict';
import { request } from 'node:http';
import { test } from 'node:test';
import { startModelProxy } from '@parcha/agentrun-kernel/host';

const { gatewayKeyRefusalOf } = await import('../dist/host/proxy.js');
const KEY = 'session-key-for-tests';
const CREDENTIAL = `dummy-provider-secret-${'k'.repeat(12)}`;
const policy = {
  id: 'test',
  routes: [{ method: 'POST', path: '/v1/test' }],
  keyOf: (headers) => String(headers.authorization ?? '').replace(/^Bearer /, ''),
  authHeaders: (credential) => ({ authorization: `Bearer ${credential}` }),
  apply: (body) => body,
  usageOf: () => ({ input: 1, output: 1, cacheRead: 0 }),
};
const body = (message, type) => JSON.stringify({ error: { message, ...(type ? { type } : {}) } });

test("only the gateway's own refusal of the key is read: a spent budget or a block, never an upstream provider's answer, a rate limit or a revoked key", () => {
  for (const [status, text] of [
    [400, body('Budget has been exceeded! Current cost: 1.2, Max budget: 1.0', 'budget_exceeded')],
    [422, body('ExceededBudget: the key is over its limit', 'budget_exceeded')],
    [429, body('Budget has been exceeded! Team=t1 Current cost: 3')],
    [401, body('Authentication Error, Team=team-a is blocked. Update via `/team/unblock` if your admin.', 'auth_error')],
    [401, body('Authentication Error, Key is blocked. Update via `/key/unblock` if you are admin.', 'auth_error')],
  ]) assert.ok(gatewayKeyRefusalOf(status, text), `${status} ${text}`);
  for (const [status, text] of [
    [402, body('Insufficient credits')],
    [429, body('Rate limit reached for requests', 'rate_limit_error')],
    [401, body('Invalid proxy server token passed', 'auth_error')],
    [400, body('litellm.BadRequestError: AnthropicException - Budget has been exceeded for this organization')],
    [403, body('This content is blocked by policy')],
    [400, body('Your request was rejected: the organization budget has been exceeded', 'invalid_request_error')],
    [400, body('The tool says the key is blocked upstream')],
    [500, body('Budget has been exceeded', 'budget_exceeded')],
    [200, body('Budget has been exceeded', 'budget_exceeded')],
  ]) assert.equal(gatewayKeyRefusalOf(status, text), undefined, `${status} ${text}`);
});

/** The client's answer from a proxy whose provider answers `status` with `text`; `told`: what keySpent was told. */
async function answered(t, status, text, waits) {
  const told = [];
  const booked = [];
  const hooks = { beforeRequest: async () => undefined, afterRequest: async (usage) => void booked.push(usage), ...(waits ? { keySpent: (said) => void told.push(said) } : {}) };
  const fetch = async () => new Response(text, { status, headers: { 'content-type': 'application/json' } });
  const p = await startModelProxy({ policy, model: 'm', origin: 'https://gateway.invalid', credential: () => CREDENTIAL, hooks, price: () => 1, log: () => {}, fetch }, KEY);
  t.after(() => p.close());
  const { hostname, port } = new URL(p.url);
  const got = await new Promise((resolve, reject) => {
    const req = request({ host: hostname, port, method: 'POST', path: '/v1/test', headers: { 'content-type': 'application/json', authorization: `Bearer ${KEY}` } }, (res) => {
      let data = '';
      res.setEncoding('utf8');
      res.on('data', (piece) => (data += piece));
      res.on('end', () => resolve({ status: res.statusCode, text: data }));
    });
    req.on('error', reject);
    req.end(JSON.stringify({ model: 'm' }));
  });
  await p.close();
  return { ...got, told, booked };
}

test('a host that waits is told the words, the credential cut, and its client is answered them as final, booked at nothing; any other answer and any other host are as before', async (t) => {
  const spent = body(`Budget has been exceeded! Key=${CREDENTIAL}`, 'budget_exceeded');
  const waits = await answered(t, 429, spent, true);
  assert.deepEqual(waits.told, ['Budget has been exceeded! Key=[redacted]']);
  assert.notEqual(waits.status, 429, 'a status the client never asks again on');
  assert.match(waits.text, /model_key_spent/);
  assert.ok(!waits.text.includes(CREDENTIAL));
  assert.deepEqual(waits.booked.map((usage) => usage.usd), [0]);
  const plain = await answered(t, 429, spent, false);
  assert.deepEqual([plain.status, plain.told, plain.text], [429, [], spent.replace(CREDENTIAL, '[redacted]')]);
  const upstream = body('Insufficient credits');
  const other = await answered(t, 402, upstream, true);
  assert.deepEqual([other.status, other.told, other.text], [402, [], upstream]);
});

test("an answer to the turn takes back a refusal before it, so a harness that goes on past one does not leave the run waiting; a side call's refusal says nothing", async (t) => {
  const told = [];
  const booked = [];
  const hooks = { beforeRequest: async () => undefined, afterRequest: async (usage) => void booked.push(usage), keySpent: (said) => void told.push(said) };
  const spent = () => new Response(body('Budget has been exceeded!', 'budget_exceeded'), { status: 400, headers: { 'content-type': 'application/json' } });
  const good = () => new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } });
  let release;
  const held = new Promise((resolve) => (release = resolve));
  const answers = [async () => (await held, good()), async () => spent(), async () => spent()];
  let asked = 0;
  const ended = [];
  const p = await startModelProxy({ onFinal: (message) => void ended.push(message), policy: { ...policy, modelOf: (sent) => sent.model }, model: 'm', origin: 'https://gateway.invalid', credential: () => CREDENTIAL, hooks, price: () => 1, log: () => {}, fetch: async () => answers[asked++]() }, KEY);
  t.after(() => p.close());
  const send = async (model) => (await fetch(`${p.url}/v1/test`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${KEY}` }, body: JSON.stringify({ model }) })).text();

  // One request is still being answered while another is refused: the first is booked at its own cost, the refused one at nothing.
  const running = send('m');
  while (asked < 1) await new Promise((resolve) => setImmediate(resolve));
  await send('m');
  assert.deepEqual(told, ['Budget has been exceeded!']);
  release();
  await running;
  assert.deepEqual(told, ['Budget has been exceeded!', undefined]);
  assert.deepEqual(booked.map((usage) => usage.usd), [0, 1]);
  const before = ended.length;
  const side = await send('a-small-model');
  assert.equal(told.length, 2, 'a side call');
  assert.deepEqual([ended.length, side.includes('agentrun_proxy')], [before, false], "a side call's refusal ends no turn");
  assert.equal(asked, 3, 'nothing is asked again');
});

test("a host that names a refusal is asked for the turn's own, on a LiteLLM gateway alone: a side call and any other provider keep the words they got", async (t) => {
  const told = [];
  const conversations = [];
  const spent = body('Budget has been exceeded!', 'budget_exceeded');
  const hooks = { beforeRequest: async () => undefined, afterRequest: async () => {}, refusalWords: (said, conversation) => (told.push(said), conversations.push(conversation), said && 'the fixed sentence') };
  const start = async (gateway) => {
    const p = await startModelProxy({ policy: { ...policy, modelOf: (sent) => sent.model }, model: 'm', ...(gateway ? { gateway } : {}), origin: 'https://gateway.invalid', credential: () => CREDENTIAL, hooks, price: () => 1, log: () => {}, fetch: async () => new Response(spent, { status: 400, headers: { 'content-type': 'application/json' } }) }, KEY);
    t.after(() => p.close());
    return async (model, headers = {}) => {
      const res = await fetch(`${p.url}/v1/test`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${KEY}`, ...headers }, body: JSON.stringify({ model }) });
      return [res.status, await res.text()];
    };
  };
  const gateway = await start('litellm');
  assert.deepEqual(await gateway('a-small-model'), [400, spent]);
  assert.deepEqual(told, [], 'a side call is not told of at all');
  assert.deepEqual(await (await start())('m'), [400, spent]);
  assert.deepEqual(told.splice(0), [undefined], 'sent, and no words named');
  assert.deepEqual(await gateway('m'), [400, JSON.stringify({ type: 'error', error: { type: 'budget_exceeded', message: 'the fixed sentence' } })]);
  assert.deepEqual(told, [undefined, 'Budget has been exceeded!'], 'each of the turn\'s requests clears, then hears its own');
  conversations.length = 0;
  await gateway('m', { 'x-agentrun-conversation': 'child-1' });
  assert.deepEqual(conversations, ['child-1', 'child-1'], 'told whose conversation it is');
});

/** A proxy on a LiteLLM gateway that refuses a spent key each time, on a host that keeps the refusal as data. */
async function refusing(t, { onKeyRefused, admit = async () => undefined } = {}) {
  const sent = [];
  const booked = [];
  const hooks = { beforeRequest: admit, afterRequest: async (usage) => void booked.push(usage), refusalWords: (said) => (said === undefined ? undefined : 'the sentence') };
  const fetch = async () => (sent.push(1), new Response(body('Budget has been exceeded!', 'budget_exceeded'), { status: 400, headers: { 'content-type': 'application/json' } }));
  const p = await startModelProxy({ policy, model: 'm', origin: 'https://gateway.invalid', credential: () => CREDENTIAL, gateway: 'litellm', hooks, price: () => 1, log: () => {}, fetch, ...(onKeyRefused ? { onKeyRefused } : {}) }, KEY);
  t.after(() => p.close());
  const post = () => globalThis.fetch(`${p.url}/v1/test`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${KEY}` }, body: JSON.stringify({ model: 'm' }) }).then(async (r) => ({ status: r.status, text: await r.text() }));
  return { p, sent, booked, post };
}

test('a host whose harness is told nothing answers a refused key as before, byte for byte, and asks the gateway again', async (t) => {
  const { sent, post } = await refusing(t);
  const expected = { status: 400, text: JSON.stringify({ type: 'error', error: { type: 'budget_exceeded', message: 'the sentence' } }) };
  assert.deepEqual(await post(), expected);
  assert.deepEqual(await post(), expected);
  assert.equal(sent.length, 2);
});

test('a request admitted while another is refused for the key is not sent and is booked at nothing; the next turn asks again', async (t) => {
  let release;
  const held = new Promise((resolve) => (release = resolve));
  let asked = 0;
  const told = [];
  const { p, sent, booked, post } = await refusing(t, { onKeyRefused: (words) => told.push(words), admit: async () => (++asked === 1 ? held : undefined) });
  const first = post();
  while (asked < 1) await new Promise((resolve) => setTimeout(resolve, 5));
  await post();
  release();
  assert.match((await first).text, /the gateway refused the run's key/);
  assert.equal(sent.length, 1);
  assert.deepEqual(told, ['the sentence']);
  assert.deepEqual(booked.map((usage) => usage.usd), [0, 0]);
  p.openTurn();
  await post();
  assert.equal(sent.length, 2);
});

test('a side call refused for the key is answered and asked again as before, on a host whose harness is told nothing', async (t) => {
  let n = 0;
  const heard = [];
  const spent = body('Budget has been exceeded!', 'budget_exceeded');
  const fetch = async () => (n++, new Response(spent, { status: 400, headers: { 'content-type': 'application/json' } }));
  const hooks = { beforeRequest: async () => undefined, afterRequest: async () => {}, refusalWords: (said) => void (said !== undefined && heard.push(said)) };
  const p = await startModelProxy({ policy: { ...policy, answers: () => false }, model: 'm', origin: 'https://gateway.invalid', credential: () => CREDENTIAL, gateway: 'litellm', hooks, price: () => 1, log: () => {}, fetch }, KEY);
  t.after(() => p.close());
  for (const _ of [1, 2]) {
    const got = await globalThis.fetch(`${p.url}/v1/test`, { method: 'POST', headers: { authorization: `Bearer ${KEY}` }, body: JSON.stringify({ model: 'm' }) });
    assert.deepEqual([got.status, await got.text()], [400, spent]);
  }
  assert.equal(n, 2);
  assert.deepEqual(heard, []);
});

test('a harness that throws on being told leaves its client the host\'s sentence alone, and the next request is still refused here', async (t) => {
  const { sent, post } = await refusing(t, { onKeyRefused: () => { throw new Error('the harness failed'); } });
  const answer = await post();
  assert.deepEqual(answer, { status: 400, text: JSON.stringify({ type: 'error', error: { type: 'budget_exceeded', message: 'the sentence' } }) });
  assert.match((await post()).text, /the gateway refused the run's key/);
  assert.equal(sent.length, 1);
});

test('a request already answering when another is refused for the key finishes, is counted once, and the harness is told once', async (t) => {
  let release;
  const held = new Promise((resolve) => (release = resolve));
  const told = [];
  const booked = [];
  let n = 0;
  const fetch = async () => (++n === 1
    ? (await held, new Response('{"ok":true}', { status: 200, headers: { 'content-type': 'application/json' } }))
    : new Response(body('Budget has been exceeded!', 'budget_exceeded'), { status: 400, headers: { 'content-type': 'application/json' } }));
  const hooks = { beforeRequest: async () => undefined, afterRequest: async (usage) => void booked.push(usage.usd), refusalWords: (said) => (said === undefined ? undefined : 'the sentence') };
  const p = await startModelProxy({ policy, model: 'm', origin: 'https://gateway.invalid', credential: () => CREDENTIAL, gateway: 'litellm', hooks, price: () => 1, log: () => {}, fetch, onKeyRefused: (words) => told.push(words) }, KEY);
  t.after(() => p.close());
  const post = () => globalThis.fetch(`${p.url}/v1/test`, { method: 'POST', headers: { authorization: `Bearer ${KEY}` }, body: JSON.stringify({ model: 'm' }) }).then(async (r) => ({ status: r.status, text: await r.text() }));
  const first = post();
  while (n < 1) await new Promise((resolve) => setTimeout(resolve, 5));
  await post();
  release();
  assert.deepEqual(await first, { status: 200, text: '{"ok":true}' });
  await p.close();
  assert.deepEqual(booked.sort(), [0, 1]);
  assert.deepEqual(told, ['the sentence']);
});

test('a spent key answered 400 or 422 halts the harness, whether or not the request streams; any other 422 passes unchanged', async (t) => {
  const spent = body('Budget has been exceeded!', 'budget_exceeded');
  const other = body('max_tokens is too large', 'invalid_request_error');
  const hooks = { beforeRequest: async () => undefined, afterRequest: async () => {}, refusalWords: (said) => (said === undefined ? undefined : 'the sentence') };
  for (const stream of [true, false]) {
    for (const [status, sent, halts] of [[400, spent, true], [422, spent, true], [422, other, false]]) {
      const told = [];
      const fetch = async () => new Response(sent, { status, headers: { 'content-type': 'application/json' } });
      const p = await startModelProxy({ policy, model: 'm', origin: 'https://gateway.invalid', credential: () => CREDENTIAL, gateway: 'litellm', hooks, price: () => 1, log: () => {}, fetch, onKeyRefused: (words) => told.push(words) }, KEY);
      t.after(() => p.close());
      const got = await globalThis.fetch(`${p.url}/v1/test`, { method: 'POST', headers: { authorization: `Bearer ${KEY}` }, body: JSON.stringify({ model: 'm', stream }) });
      const text = await got.text();
      assert.deepEqual(told, halts ? ['the sentence'] : [], `${status}, stream ${stream}`);
      if (halts) assert.match(text, /the sentence/);
      else assert.deepEqual([got.status, text], [status, sent]);
    }
  }
});
