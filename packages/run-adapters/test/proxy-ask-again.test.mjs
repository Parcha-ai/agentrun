// The gateway refuses the run's key while other requests of the same run are open: the refused one waits for them to end
// and is asked once more. One whose words and the run's spend allow it is asked again after gaps. No network.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { modelPortFor, RUNNER_RECORDS } from '@parcha/agentrun-kernel';
import * as cap from '@parcha/agentrun-kernel/kernel/cap';
import { startModelProxy } from '@parcha/agentrun-kernel/host';
import { memorySessionStore } from '@parcha/agentrun-kernel/testing';
import { ASK_AGAIN_GAPS_MS } from '../dist/host/ask-again.js';

const KEY = 'session-key-for-tests';
const policy = {
  id: 'test',
  routes: [{ method: 'POST', path: '/v1/test' }],
  keyOf: (headers) => String(headers.authorization ?? '').replace(/^Bearer /, ''),
  authHeaders: (credential) => ({ authorization: `Bearer ${credential}` }),
  apply: (body) => body,
  usageOf: () => ({ input: 1, output: 1, cacheRead: 0 }),
};
const refusal = (message = 'Budget has been exceeded!', status = 400) => () => new Response(JSON.stringify({ error: { message, type: status === 401 ? 'auth_error' : 'budget_exceeded' } }), { status, headers: { 'content-type': 'application/json' } });
const refused = refusal();
const good = () => new Response('{"ok":true}', { status: 200, headers: { 'content-type': 'application/json' } });
const until = async (ready, what) => {
  for (const end = Date.now() + 8000; !ready(); await new Promise((resolve) => setTimeout(resolve, 5))) assert.ok(Date.now() < end, `never: ${what}`);
};
const settle = () => new Promise((resolve) => setTimeout(resolve, 60));

/** A proxy whose gateway answers each request as its name's next entry of `script` says ('held': once `free(name)` is
 *  called). `asked`: the names in the order they reached the gateway; `cut`: those whose request was aborted there. */
async function gateway(t, script, { waits = true, spentUsd, optional, onBody = () => {} } = {}) {
  const asked = [], cut = [], told = [], booked = [], final = [], logged = [], held = new Map();
  const shared = { beforeRequest: async () => ({}), afterRequest: async (usage, _ticket, ended) => void booked.push([usage.usd, ended.label ?? ended.end]), ...(waits ? { keySpent: (said) => void told.push(said) } : {}), ...(spentUsd === undefined ? {} : { spentUsd: () => spentUsd }) };
  const fetchOne = async (_url, { body, signal }) => {
    const { name } = JSON.parse(body);
    asked.push(name);
    onBody(JSON.parse(body));
    const next = script[name].shift();
    if (next !== 'held') return next();
    return new Promise((resolve, reject) => {
      let whole = false;
      held.set(name, () => { whole = true; resolve(good()); });
      // The proxy aborts a request's signal once its client has its answer too: only one with none yet is cut.
      signal.addEventListener('abort', () => { if (!whole) cut.push(name); reject(signal.reason); });
    });
  };
  const start = () => startModelProxy({ policy, optional, model: 'm', origin: 'https://gateway.invalid', credential: () => 'provider-secret', hooks: shared, price: () => 1, log: (...line) => void logged.push(line), onFinal: (words) => void final.push(words), fetch: fetchOne }, KEY);
  const p = await start();
  t.after(() => p.close());
  const send = (name, { signal, at = p, more = {} } = {}) => fetch(`${at.url}/v1/test`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${KEY}` }, body: JSON.stringify({ model: 'm', name, ...more }), signal })
    .then(async (answer) => ({ status: answer.status, text: await answer.text() }), () => ({ left: true }));
  return { p, start, send, asked, cut, told, booked, final, logged, free: (name) => held.get(name)() };
}

test('three requests are open and the fourth is refused: it waits for them, is asked once more and answered; none is cut, the run does not wait, each is booked once', async (t) => {
  const g = await gateway(t, { a: ['held'], b: ['held'], c: ['held'], d: [refused, good] });
  const open = [];
  for (const name of ['a', 'b', 'c']) { open.push(g.send(name)); await until(() => g.asked.includes(name), name); }
  const fourth = g.send('d');
  await until(() => g.asked.length === 4, 'the fourth asked');
  g.free('a');
  g.free('b');
  await Promise.all(open.slice(0, 2));
  await settle();
  assert.deepEqual(g.asked, ['a', 'b', 'c', 'd'], 'one is still open: nothing is asked yet');
  g.free('c');
  assert.equal((await fourth).status, 200);
  assert.deepEqual((await Promise.all(open)).map((answer) => answer.status), [200, 200, 200]);
  assert.deepEqual([g.asked, g.cut, g.final], [['a', 'b', 'c', 'd', 'd'], [], []]);
  assert.deepEqual(g.told.filter((said) => said !== undefined), []);
  await until(() => g.booked.length === 4, 'four bookings');
  assert.deepEqual(g.booked.map(([usd]) => usd), [1, 1, 1, 1]);
});

test('refused again after the wait: the refusal is final, told once and booked at nothing, and nothing is asked a third time', async (t) => {
  const g = await gateway(t, { a: ['held'], d: [refused, refused, good] });
  const open = g.send('a');
  await until(() => g.asked.length === 1, 'a');
  const second = g.send('d');
  await until(() => g.asked.length === 2, 'd');
  await settle();
  assert.deepEqual([g.told, g.final], [[], []], 'nothing is said while it waits');
  g.free('a');
  await open;
  assert.match((await second).text, /model_key_spent/);
  await settle();
  assert.deepEqual(g.asked, ['a', 'd', 'd']);
  assert.deepEqual([g.told.filter((said) => said !== undefined), g.final], [['Budget has been exceeded!'], ['Budget has been exceeded!']]);
  assert.deepEqual(g.booked.map(([usd]) => usd), [1, 0]);
});

test('a setting the request can do without is refused, then the key as spent on the second try: the usual refusal of a spent key, told once, booked once at nothing, and no third try', async (t) => {
  const forgotten = [];
  const optional = {
    without: ({ extra, ...body }, headers) => extra === undefined ? undefined : { body, headers: { ...headers } },
    refusedBy: (words) => words.includes('extra'),
    wasRefused: async () => false,
    refused: async (_conversation, of) => void forgotten.push(of),
  };
  const bodies = [];
  const g = await gateway(t, { d: [refusal('extra: Extra inputs are not permitted'), refused, good] }, { optional, onBody: (body) => bodies.push(body) });
  const answer = await g.send('d', { more: { extra: true } });
  assert.match(answer.text, /model_key_spent/);
  await until(() => g.booked.length === 1, 'its booking');
  await settle();
  assert.deepEqual(bodies.map((body) => body.extra), [true, undefined]);
  assert.deepEqual(forgotten, [{ status: 400, model: 'm' }]);
  assert.deepEqual([g.asked, g.told], [['d', 'd'], ['Budget has been exceeded!']]);
  assert.deepEqual(g.booked.map(([usd]) => usd), [0]);
});

test('its client leaves during the wait: it ends at once, is never asked again and is booked at nothing; the next request goes', async (t) => {
  const g = await gateway(t, { a: ['held'], d: [refused, good], e: [good] });
  const open = g.send('a');
  await until(() => g.asked.length === 1, 'a');
  const leaving = new AbortController();
  const second = g.send('d', { signal: leaving.signal });
  await until(() => g.asked.length === 2, 'd');
  await settle();
  leaving.abort();
  assert.deepEqual(await second, { left: true });
  await until(() => g.booked.length === 1, 'its booking');
  assert.deepEqual(g.booked, [[0, 'status']]);
  assert.equal((await g.send('e')).status, 200);
  g.free('a');
  await open;
  await settle();
  assert.deepEqual([g.asked, g.told.filter((said) => said !== undefined)], [['a', 'd', 'e'], []]);
});

test('the proxy closes during the wait: what waits ends at once, asked nothing more, booked at nothing', async (t) => {
  const g = await gateway(t, { a: ['held'], d: [refused, good], e: [good] });
  void g.send('a');
  await until(() => g.asked.length === 1, 'a');
  const second = g.send('d');
  await until(() => g.asked.length === 2, 'd');
  await settle();
  const third = g.send('e');
  await settle();
  const began = Date.now();
  await g.p.close();
  await Promise.all([second, third]);
  await until(() => g.booked.length === 3, 'every booking');
  assert.ok(Date.now() - began < 1000, 'at once');
  assert.deepEqual([g.asked, g.told], [['a', 'd'], []]);
  assert.deepEqual(g.booked.filter(([usd]) => usd === 0).map(([, label]) => label).sort(), ['never_left', 'status']);
});

test('nothing else is open: no wait, the refusal is final at once; and a blocked key is never waited on', async (t) => {
  const alone = await gateway(t, { d: [refused, good] });
  const began = Date.now();
  assert.match((await alone.send('d')).text, /model_key_spent/);
  assert.ok(Date.now() - began < 1000, 'at once');
  assert.deepEqual([alone.asked, alone.told], [['d'], ['Budget has been exceeded!']]);

  const words = 'Authentication Error, Key is blocked. Update via `/key/unblock` if you are admin.';
  const blocked = await gateway(t, { a: ['held'], d: [refusal(words, 401), good] });
  const open = blocked.send('a');
  await until(() => blocked.asked.length === 1, 'a');
  assert.match((await blocked.send('d')).text, /model_key_spent/);
  assert.deepEqual([blocked.asked, blocked.told], [['a', 'd'], [words]]);
  blocked.free('a');
  await open;
});

test('a request that comes during the wait goes after the one that waits; one whose client leaves meanwhile was never sent', async (t) => {
  const g = await gateway(t, { a: ['held'], d: [refused, good], e: [good], f: [good] });
  const open = g.send('a');
  await until(() => g.asked.length === 1, 'a');
  const waits = g.send('d');
  await until(() => g.asked.length === 2, 'd');
  await settle();
  const leaving = new AbortController();
  const gone = g.send('f', { signal: leaving.signal });
  const after = g.send('e');
  await settle();
  assert.deepEqual(g.asked, ['a', 'd'], 'neither is sent yet');
  leaving.abort();
  await gone;
  await until(() => g.booked.length === 1, 'its booking');
  assert.deepEqual(g.booked, [[0, 'never_left']]);
  g.free('a');
  assert.deepEqual((await Promise.all([open, waits, after])).map((answer) => answer.status), [200, 200, 200]);
  assert.deepEqual(g.asked, ['a', 'd', 'd', 'e']);
});

test('two are refused together: they are asked again one after the other, neither waiting on the other', async (t) => {
  const g = await gateway(t, { a: ['held'], c: [refused, 'held'], d: [refused, good] });
  const open = g.send('a');
  await until(() => g.asked.length === 1, 'a');
  const first = g.send('c');
  await until(() => g.asked.length === 2, 'c');
  await settle();
  // Another proxy of the same run (a model tier's) is on the same key: its requests are in the same line.
  const tier = await g.start();
  t.after(() => tier.close());
  const second = g.send('d', { at: tier });
  await settle();
  g.free('a');
  await open;
  await until(() => g.asked.length === 3, 'c asked again');
  await settle();
  assert.deepEqual(g.asked, ['a', 'c', 'c']);
  g.free('c');
  await until(() => g.asked.includes('d'), 'd');
  assert.equal((await first).status, 200);
  await second;
  assert.deepEqual(g.asked.slice(0, 4), ['a', 'c', 'c', 'd']);
});

test('a host whose run does not wait for its key (a terminal) is served the same: asked once more after the open one, then answered or refused in the gateway\'s own words', async (t) => {
  for (const [second, status] of [[good, 200], [refused, 400]]) {
    const g = await gateway(t, { a: ['held'], d: [refused, second] }, { waits: false });
    const open = g.send('a');
    await until(() => g.asked.length === 1, 'a');
    const waits = g.send('d');
    await until(() => g.asked.length === 2, 'd');
    await settle();
    g.free('a');
    await open;
    const answer = await waits;
    assert.equal(answer.status, status);
    if (status === 400) assert.match(answer.text, /Budget has been exceeded!/);
    assert.deepEqual([g.asked, g.final], [['a', 'd', 'd'], []]);
  }
});

// A gateway with room for two requests at a time, each leaving a moment after its answer's end: three threads ask on, each
// its next request once its last is answered.
test('three threads where two fit at a time: every step of each is answered and nothing is refused to a client, until there is no room for one request alone', async (t) => {
  const TAKES = 6, LEAVES = 2, ROOM = 17;
  let used = 0, open = 0;
  const told = [], answered = [];
  const hooks = { beforeRequest: async () => ({}), afterRequest: async () => {}, keySpent: (said) => void (said !== undefined && told.push(said)) };
  const fetchOne = async () => {
    if (used + open + TAKES > ROOM) return refused();
    open += TAKES;
    await new Promise((resolve) => setTimeout(resolve, 30));
    setTimeout(() => { open -= TAKES; used += LEAVES; }, 100);
    return good();
  };
  const p = await startModelProxy({ policy, model: 'm', origin: 'https://gateway.invalid', credential: () => 'provider-secret', hooks, price: () => 1, log: () => {}, fetch: fetchOne }, KEY);
  t.after(() => p.close());
  const thread = async (name) => {
    for (;;) {
      const answer = await fetch(`${p.url}/v1/test`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${KEY}` }, body: JSON.stringify({ model: 'm', name }) });
      await answer.text();
      if (answer.status !== 200) return used;
      answered.push(name);
    }
  };
  const ends = await Promise.all(['one', 'two', 'three'].map(thread));
  // After six steps 12 of 17 are used, and 6 more do not fit.
  assert.equal(answered.length, 6, answered.join(' '));
  assert.deepEqual([...new Set(answered)].sort(), ['one', 'three', 'two']);
  for (const at of ends) assert.ok(at + TAKES > ROOM, `refused with ${at} used: one request alone still fit`);
  assert.equal(told.length > 0, true);
});

test('the wait has an end: an open request that never ends holds the refused one ten minutes, then its refusal stands and those behind it go', async (t) => {
  const { askLineOf, ASK_AGAIN_WITHIN_MS } = await import('../dist/host/ask-again.js');
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const line = askLineOf({}), [hangs, waits] = [{}, {}], stays = new AbortController().signal;
  line.sent(hangs);
  line.sent(waits);
  let again, passed = false;
  void line.again(waits, stays).then((is) => (again = is));
  void line.turn(stays).then(() => (passed = true));
  const turnOver = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); };
  t.mock.timers.tick(ASK_AGAIN_WITHIN_MS - 1);
  await turnOver();
  assert.deepEqual([again, passed], [undefined, false]);
  t.mock.timers.tick(1);
  await turnOver();
  assert.deepEqual([again, passed, ASK_AGAIN_WITHIN_MS], [false, true, 600_000]);
});

// The further asks: the gaps' timers are held and fired by hand, never slept. Every other timer is the real one.
const GAPS = [500, 1_000, 2_000, 4_000, 8_000, 15_000, 35_000];
/** The gateway's sentence for `holder`'s budget (LiteLLM 1.112.2). */
const over = (holder, cost = '10.0', budget = '10.0') => `Budget has been exceeded! ${holder} Current cost: ${cost}, Max budget: ${budget}`;
const KEYS = 'Key=run-key (sk-...abcd)';
const keyRefusal = (message = over(KEYS)) => refusal(message, 422);
/** Holds each timer set for one of the line's gaps: `armed` says which wait, `fire` ends the oldest. */
const holdGaps = (t) => {
  const real = globalThis.setTimeout, held = [];
  t.mock.method(globalThis, 'setTimeout', (run, ms, ...rest) => (ASK_AGAIN_GAPS_MS.includes(ms) ? (held.push({ ms, run }), { unref() {} }) : real(run, ms, ...rest)));
  return { armed: () => held.map((timer) => timer.ms), fire: () => held.shift().run() };
};
const clocked = async (t, script, options) => {
  const g = await gateway(t, script, options);
  return { ...g, ...holdGaps(t) };
};
/** Fires the gaps in turn: each is the one armed, nothing is asked until it ends, and `name` is asked again then. */
const through = async (g, name, gaps) => {
  for (const gap of gaps) {
    await until(() => g.armed().length === 1, `a gap of ${gap} ms`);
    const before = g.asked.length;
    await settle();
    assert.deepEqual([g.armed(), g.asked.length], [[gap], before]);
    g.fire();
    await until(() => g.asked.length === before + 1, `asked after ${gap} ms`);
    assert.equal(g.asked.at(-1), name);
  }
};
const spentKey = (g) => g.told.filter((said) => said !== undefined).length;

for (const [name, words] of [
  ['equal to its budget', over(KEYS)],
  ['equal but for a rounding tail', over(KEYS, '6.400000000000001', '6.4')],
  ['equal, the key named another way', over('Key=key')],
]) {
  test(`alone, the key named at a cost ${name}, with little spent: asked again after growing gaps, answered at the third ask and booked once`, async (t) => {
    const no = keyRefusal(words);
    const g = await clocked(t, { d: [no, no, good] }, { spentUsd: 3 });
    const answer = g.send('d');
    await until(() => g.asked.length === 1, 'd');
    await through(g, 'd', GAPS.slice(0, 2));
    assert.equal((await answer).status, 200);
    await until(() => g.booked.length === 1, 'one booking');
    assert.deepEqual([g.asked.length, spentKey(g), g.final, g.booked.map(([usd]) => usd)], [3, 0, [], [1]]);
    const said = g.logged.filter(([, data]) => data?.asks !== undefined);
    assert.deepEqual(said.map(([, data]) => data.asks), [2], 'one line for all of them');
    assert.ok(!/run-key|sk-|budget has been/i.test(JSON.stringify(g.logged)), 'neither the key nor the words are logged');
  });
}

for (const [name, second] of [
  ["a team's budget", refusal(over('Team=t-1'), 422)],
  ['a cost above the budget', keyRefusal(over(KEYS, '10.4'))],
  ['a block', refusal('Authentication Error, Key is blocked. Update via `/key/unblock` if you are admin.', 401)],
]) {
  test(`asked again and then refused for ${name}: final at once`, async (t) => {
    const g = await clocked(t, { d: [keyRefusal(), second, good] }, { spentUsd: 0 });
    const answer = g.send('d');
    await until(() => g.asked.length === 1, 'd');
    await through(g, 'd', GAPS.slice(0, 1));
    assert.match((await answer).text, /model_key_spent/);
    assert.deepEqual([g.asked.length, g.armed(), spentKey(g)], [2, [], 1]);
  });
}

test('refused for good: 8 requests in all, after the last gap the refusal stands, told once and booked at nothing; the next refused request is not waited for', async (t) => {
  const no = keyRefusal();
  const g = await clocked(t, { d: [no, ...GAPS.map(() => no), good], e: [no, good] }, { spentUsd: 0 });
  const answer = g.send('d');
  await until(() => g.asked.length === 1, 'd');
  await through(g, 'd', GAPS);
  assert.match((await answer).text, /model_key_spent/);
  await until(() => g.booked.length === 1, 'one booking');
  assert.deepEqual([g.asked.length, spentKey(g), g.booked.map(([usd]) => usd)], [8, 1, [0]]);
  assert.match((await g.send('e')).text, /model_key_spent/);
  assert.deepEqual([g.asked.length, g.armed()], [9, []], 'asked once, with no gap');
});

// What a gateway set aside for a stopped request can stand in its counter for about 60 seconds.
for (const share of [0.8, 0.4]) {
  test(`alone, with ${share} of the budget spent, refused for 62 seconds and then accepted: the turn goes on`, async (t) => {
    let passedMs = 0;
    const later = () => (passedMs < 62_000 ? keyRefusal()() : good());
    const g = await clocked(t, { d: Array(10).fill(later) }, { spentUsd: 10 * share });
    let answer;
    void g.send('d').then((is) => (answer = is));
    await until(() => g.asked.length === 1, 'd');
    while (!answer) {
      await until(() => answer || g.armed().length === 1, 'a gap or the answer');
      if (answer) break;
      const before = g.asked.length;
      passedMs += g.armed()[0];
      g.fire();
      await until(() => g.asked.length === before + 1, 'asked again');
      await settle();
    }
    assert.equal(answer.status, 200, answer.text);
    await until(() => g.booked.length === 1, 'one booking');
    assert.deepEqual([g.asked.length, passedMs, spentKey(g), g.booked.map(([usd]) => usd)], [8, 65_500, 0, [1]]);
  });
}

for (const [name, words, spentUsd] of [
  ['the run has spent the whole budget', undefined, 10],
  ['the run has spent all but a rounding tail of it', undefined, 9.999999999999],
  ['the run has spent more than the budget', undefined, 10.2],
  ["the run's spend is not known", undefined, null],
  ['the cost is above the budget', over(KEYS, '10.4'), 0],
  ['the cost is just past rounding above it', over(KEYS, '10.0000001'), 0],
  ['the cost is below the budget', over(KEYS, '9.9'), 0],
  ["the budget is a team's", over('Team=t-1'), 0],
  ['the refusal names no holder', 'Budget has been exceeded! Current cost: 10.0, Max budget: 10.0', 0],
  ['the refusal names no figure', 'Budget has been exceeded!', 0],
  ['the words are not known', 'ExceededBudget: Key over 1d budget. Spend=$10.0000, Limit=$10.00', 0],
  ['more words follow', `${over(KEYS)}. See the docs`, 0],
]) {
  test(`alone and ${name}: final at once, asked once`, async (t) => {
    const g = await clocked(t, { d: [keyRefusal(words), good] }, { spentUsd });
    assert.match((await g.send('d')).text, /model_key_spent/);
    assert.deepEqual([g.asked, spentKey(g)], [['d'], 1]);
  });
}

for (const passed of [0, GAPS.length - 1]) {
  test(`its client stops during gap ${passed + 1}: it ends at once, is asked no more and is booked at nothing`, async (t) => {
    const no = keyRefusal();
    const g = await clocked(t, { d: [...Array(passed + 1).fill(no), good], e: [good] }, { spentUsd: 8 });
    const stop = new AbortController();
    const answer = g.send('d', { signal: stop.signal });
    await until(() => g.asked.length === 1, 'd');
    await through(g, 'd', GAPS.slice(0, passed));
    await until(() => g.armed().length === 1, 'the gap');
    assert.deepEqual(g.armed(), [GAPS[passed]]);
    stop.abort();
    assert.deepEqual(await answer, { left: true });
    await until(() => g.booked.length === 1, 'its booking');
    assert.equal((await g.send('e')).status, 200);
    await settle();
    assert.deepEqual([g.asked.filter((name) => name === 'd').length, g.asked.at(-1), g.booked.map(([usd]) => usd), spentKey(g)], [passed + 1, 'e', [0, 1], 0]);
  });
}

// The run's own cap and booking behind the proxy: a session's model port, judged by runCap.
const PRICED = { id: 'm', api: 'openai', price: { input: 1, output: 1 }, outputCeiling: 100, chargedBy: 'openai' };
async function capped(t, answers, capUsd) {
  const sessions = memorySessionStore();
  const run = cap.runCap({ sessions, capUsd: () => capUsd, modelOf: () => PRICED });
  // Read through the session the booking writes: opening it again would take its claim.
  const session = await sessions.open('chat:s');
  const booking = await modelPortFor(session, { key: 'chat:s', beforeRequest: run.before });
  const sent = [];
  const limited = { ...policy, outputAsked: (body) => body.max_tokens, limitOutput: (body, tokens) => ({ ...body, max_tokens: Math.min(body.max_tokens, tokens) }) };
  const p = await startModelProxy({ policy: limited, model: 'm', origin: 'https://gateway.invalid', credential: () => 'provider-secret', hooks: booking.models, price: () => 0.00001, log: () => {}, fetch: async (_url, { body }) => (sent.push(String(body)), answers.shift()()) }, KEY);
  t.after(() => p.close());
  const send = (extra = {}) => fetch(`${p.url}/v1/test`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${KEY}` }, body: JSON.stringify({ model: 'm', max_tokens: 100, ...extra }) })
    .then(async (answer) => ({ status: answer.status, text: await answer.text() }));
  const records = async (kind) => (await session.read()).filter((record) => record.kind === kind).map((record) => record.data);
  return { send, sent, booking, records };
}

test('over all the gaps: no model request is booked and nothing more is set aside at the run than before', async (t) => {
  const no = keyRefusal();
  const c = await capped(t, [no, ...GAPS.map(() => no), good], 1);
  const g = holdGaps(t);
  const answer = c.send();
  await until(() => g.armed().length === 1, 'the first gap');
  const held = c.booking.heldUsd();
  assert.ok(held > 0, `the request's own hold: ${held}`);
  for (const gap of GAPS) {
    await until(() => g.armed().length === 1, `a gap of ${gap} ms`);
    assert.deepEqual([g.armed(), c.booking.heldUsd(), (await c.records(RUNNER_RECORDS.request)).length, (await c.records('runner.turn')).length], [[gap], held, 1, 0]);
    g.fire();
  }
  assert.match((await answer).text, /Budget has been exceeded/);
  await settle();
  assert.deepEqual([c.sent.length, c.booking.spentUsd(), c.booking.heldUsd(), (await c.records('runner.turn')).map((turn) => turn.usd)], [8, 0, 0, [0]]);
});

test("the run's cap holds while a request is asked again: the same admitted bytes are sent, and one with no room under the cap is refused unsent", async (t) => {
  const c = await capped(t, [keyRefusal(), good, good], 0.001);
  const g = holdGaps(t);
  const first = c.send();
  await until(() => g.armed().length === 1, 'the gap');
  const over = await c.send({ padding: 'x'.repeat(20_000) });
  assert.match(over.text, /spend_cap_reached/);
  assert.equal(c.sent.length, 1, 'the one past the cap never left');
  g.fire();
  assert.equal((await first).status, 200);
  assert.deepEqual([c.sent.length, c.sent[1]], [2, c.sent[0]]);
});

test('a request that comes during the gaps waits in line and goes once the first is answered', async (t) => {
  const g = await clocked(t, { d: [keyRefusal(), good], e: [good] }, { spentUsd: 0 });
  const first = g.send('d');
  await until(() => g.asked.length === 1, 'd');
  await settle();
  const second = g.send('e');
  await settle();
  assert.deepEqual(g.asked, ['d'], 'the second is not sent');
  g.fire();
  assert.deepEqual((await Promise.all([first, second])).map((one) => one.status), [200, 200]);
  assert.deepEqual(g.asked, ['d', 'd', 'e']);
});

test('refused again after the wait for the others, with little spent: it goes on with the gaps', async (t) => {
  const no = keyRefusal();
  const g = await clocked(t, { a: ['held'], d: [no, no, good] }, { spentUsd: 1 });
  const open = g.send('a');
  await until(() => g.asked.length === 1, 'a');
  const second = g.send('d');
  await until(() => g.asked.length === 2, 'd');
  await settle();
  g.free('a');
  await open;
  await settle();
  await until(() => g.armed().length === 1, 'the wait after the others');
  g.fire();
  await until(() => g.asked.length === 3, 'the ask after the others');
  await through(g, 'd', GAPS.slice(0, 1));
  assert.equal((await second).status, 200);
  assert.deepEqual([g.asked, spentKey(g)], [['a', 'd', 'd', 'd'], 0]);
});
