// The model gateway's refusal of the request's own key (a spent budget, a blocked team or key): a host that gives
// ModelProxyHooks.keySpent is told the gateway's words and its client is answered them as final. So is the client of a host
// that gives none, where a spent budget comes at 429, which it would read as a rate limit. Every other error answer passes
// as before. No network.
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
// Each row's second booking, as it was before a refusal's take-back read the answer's end.
const ROW_USD = [70, 73, 24, 55, 11];
// A blocked key is final at once, whatever else is open; a spent one waits for the others first (proxy-ask-again.test.mjs).
const BLOCKED = 'Key is blocked. Update via `/key/unblock` if you are admin.';
const body = (message, type) => JSON.stringify({ error: { message, ...(type ? { type } : {}) } });

test("only the gateway's own refusal of the key is read: a spent budget or a block, never an upstream provider's answer, a rate limit or a revoked key", () => {
  for (const [status, text] of [
    [400, body('Budget has been exceeded! Current cost: 1.2, Max budget: 1.0', 'budget_exceeded')],
    [422, body('ExceededBudget: the key is over its limit', 'budget_exceeded')],
    [429, body('Budget has been exceeded! Team=t1 Current cost: 3')],
    [422, JSON.stringify({ error: { message: 'Request refused', type: 'invalid_request_error', litellm_error_type: 'budget_exceeded' } })],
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

test('a host that waits is told the words, the credential cut, and its client is answered them as final, booked at nothing; any other answer is as before', async (t) => {
  const spent = body(`Budget has been exceeded! Key=${CREDENTIAL}`, 'budget_exceeded');
  const waits = await answered(t, 429, spent, true);
  assert.deepEqual(waits.told, ['Budget has been exceeded! Key=[redacted]']);
  assert.notEqual(waits.status, 429, 'a status the client never asks again on');
  assert.match(waits.text, /model_key_spent/);
  assert.ok(!waits.text.includes(CREDENTIAL));
  assert.deepEqual(waits.booked.map((usage) => usage.usd), [0]);
  const upstream = body('Insufficient credits');
  const other = await answered(t, 402, upstream, true);
  assert.deepEqual([other.status, other.told, other.text], [402, [], upstream]);
});

test('a host that does not wait: a spent budget at 429 is answered as final too, in the same words; at another status, and a rate limit, as before', async (t) => {
  const spent = body(`Budget has been exceeded! Key=${CREDENTIAL}`, 'budget_exceeded');
  const plain = await answered(t, 429, spent, false);
  assert.equal(plain.status, 400, 'a status the client never asks again on');
  assert.deepEqual(JSON.parse(plain.text).error, { message: 'Budget has been exceeded! Key=[redacted]', type: 'agentrun_proxy', code: 'model_key_spent' });
  assert.deepEqual([plain.told, plain.booked.map((usage) => usage.usd)], [[], [0]]);
  const team = 'Budget has been exceeded! Team=ws:t-1 Current cost: 3.02, Max budget: 3.0';
  assert.equal(JSON.parse((await answered(t, 429, body(team, 'budget_exceeded'), false)).text).error.message, team, "a team's budget, its sentence whole");
  const elsewhere = await answered(t, 422, spent, false);
  assert.deepEqual([elsewhere.status, elsewhere.text], [422, spent.replace(CREDENTIAL, '[redacted]')]);
  const limit = body('Rate limit reached for requests', 'rate_limit_error');
  const limited = await answered(t, 429, limit, false);
  assert.deepEqual([limited.status, limited.text], [429, limit]);
});

test("an answer to the turn takes back a refusal before it, so a harness that goes on past one does not leave the run waiting; a side call's refusal says nothing", async (t) => {
  const told = [];
  const booked = [];
  const hooks = { beforeRequest: async () => undefined, afterRequest: async (usage) => void booked.push(usage), keySpent: (said) => void told.push(said) };
  const spent = () => new Response(body(BLOCKED, 'auth_error'), { status: 401, headers: { 'content-type': 'application/json' } });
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
  assert.deepEqual(told, [BLOCKED]);
  release();
  await running;
  assert.deepEqual(told, [BLOCKED, undefined]);
  assert.deepEqual(booked.map((usage) => usage.usd), [0, 1]);
  const before = ended.length;
  const side = await send('a-small-model');
  assert.equal(told.length, 2, 'a side call');
  assert.deepEqual([ended.length, side.includes('agentrun_proxy')], [before, false], "a side call's refusal ends no turn");
  assert.equal(asked, 3, 'nothing is asked again');
});

test("an answer takes a refusal back once it has completed without an error: one that fails after its headers leaves the run waiting", async (t) => {
  const event = (data) => `data: ${JSON.stringify(data)}\n\n`;
  const endings = [
    ['an error event', (controller) => { controller.enqueue(new TextEncoder().encode(event({ error: { message: 'the provider failed' } }))); controller.close(); }, [BLOCKED]],
    ['a lost connection', (controller) => controller.error(new Error('the connection was lost')), [BLOCKED]],
    ['its end', (controller) => { controller.enqueue(new TextEncoder().encode(event({ ok: true }))); controller.close(); }, [BLOCKED, undefined]],
  ];
  for (const [name, finish, expected] of endings) {
    const told = [];
    const hooks = { beforeRequest: async () => undefined, afterRequest: async () => {}, keySpent: (said) => void told.push(said) };
    let stream;
    const first = async () => new Response(new ReadableStream({ start: (controller) => { stream = controller; controller.enqueue(new TextEncoder().encode(event({ started: true }))); } }), { status: 200, headers: { 'content-type': 'text/event-stream' } });
    const refused = async () => new Response(body(BLOCKED, 'auth_error'), { status: 401, headers: { 'content-type': 'application/json' } });
    // The refusal is read first, then the other request gets its headers, and only then does its stream end.
    let release;
    const held = new Promise((resolve) => (release = resolve));
    const answers = [async () => (await held, first()), refused];
    let asked = 0;
    const p = await startModelProxy({ policy, model: 'm', origin: 'https://gateway.invalid', credential: () => CREDENTIAL, hooks, price: () => 1, log: () => {}, fetch: async () => answers[asked++]() }, KEY);
    t.after(() => p.close());
    const send = () => fetch(`${p.url}/v1/test`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${KEY}` }, body: JSON.stringify({ model: 'm' }) });
    const running = send();
    while (asked < 1) await new Promise((resolve) => setImmediate(resolve));
    await (await send()).text();
    release();
    const answer = await running;
    assert.deepEqual(told, [BLOCKED], `${name}: an answer that only began takes nothing back`);
    finish(stream);
    await answer.text().catch(() => {});
    assert.deepEqual(told, expected, name);
  }
});

test("only a whole answer takes a refusal back, streamed or not; what each answer books is its own", async (t) => {
  const event = (data) => `data: ${JSON.stringify(data)}\n\n`;
  const bytes = (text) => new TextEncoder().encode(text);
  const stream = (pieces, cut) => () => new Response(new ReadableStream({ async start(controller) {
    for (const piece of pieces) controller.enqueue(bytes(piece));
    if (!cut) return controller.close();
    await new Promise((resolve) => setTimeout(resolve, 20));
    controller.error(new Error('the connection was lost'));
  } }), { status: 200, headers: { 'content-type': 'text/event-stream' } });
  const rows = [
    ['an error event in words', stream([event({ started: true }), 'event: error\ndata: the provider answered 529\n\n']), false, ROW_USD[0]],
    ['a JSON error with no blank line after it', stream([event({ started: true }), event({ error: { message: 'the provider failed' } }).trimEnd()]), false, ROW_USD[1]],
    ['a stream that breaks off with no end mark', stream([event({ started: true })], true), false, ROW_USD[2]],
    ['a whole streamed answer', stream([event({ started: true }), event({ type: 'message_stop' })]), true, ROW_USD[3]],
    ['a whole unstreamed answer', () => new Response('{"ok":true}', { status: 200, headers: { 'content-type': 'application/json' } }), true, ROW_USD[4]],
  ];
  for (const [name, second, takesBack, usd] of rows) {
    const told = [];
    const booked = [];
    const hooks = { beforeRequest: async () => undefined, afterRequest: async (usage) => void booked.push(usage.usd), keySpent: (said) => void told.push(said) };
    const answers = [() => new Response(body('Budget has been exceeded!', 'budget_exceeded'), { status: 400, headers: { 'content-type': 'application/json' } }), second];
    let asked = 0;
    // The usage is the length of what was read of the answer, and its price that number: a change of either shows.
    const p = await startModelProxy({ policy: { ...policy, usageOf: (text) => ({ input: text.length, output: 0, cacheRead: 0 }) }, model: 'm', origin: 'https://gateway.invalid', credential: () => CREDENTIAL, hooks, price: (model, usage) => usage.input, log: () => {}, fetch: async () => answers[asked++]() }, KEY);
    t.after(() => p.close());
    const send = async () => (await fetch(`${p.url}/v1/test`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${KEY}` }, body: JSON.stringify({ model: 'm' }) })).text();
    await send();
    await send().catch(() => {});
    // Told by the time the client has its answer, so before anything it asks next.
    const atAnswer = [...told];
    await p.close();
    assert.deepEqual(atAnswer, takesBack ? ['Budget has been exceeded!', undefined] : ['Budget has been exceeded!'], name);
    assert.deepEqual(booked, [0, usd], `${name}: booked`);
  }
});
