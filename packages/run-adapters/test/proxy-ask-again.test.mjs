// The gateway refuses the run's key while other requests of the same run are open: the refused one waits for them to end
// and is asked once more, and the gateway's second answer stands. No network.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { startModelProxy } from '@parcha/agentrun-kernel/host';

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
async function gateway(t, script, { waits = true } = {}) {
  const asked = [], cut = [], told = [], booked = [], final = [], held = new Map();
  const shared = { beforeRequest: async () => ({}), afterRequest: async (usage, _ticket, ended) => void booked.push([usage.usd, ended.label ?? ended.end]), ...(waits ? { keySpent: (said) => void told.push(said) } : {}) };
  const fetchOne = async (_url, { body, signal }) => {
    const { name } = JSON.parse(body);
    asked.push(name);
    const next = script[name].shift();
    if (next !== 'held') return next();
    return new Promise((resolve, reject) => {
      let whole = false;
      held.set(name, () => { whole = true; resolve(good()); });
      // The proxy aborts a request's signal once its client has its answer too: only one with none yet is cut.
      signal.addEventListener('abort', () => { if (!whole) cut.push(name); reject(signal.reason); });
    });
  };
  const start = () => startModelProxy({ policy, model: 'm', origin: 'https://gateway.invalid', credential: () => 'provider-secret', hooks: shared, price: () => 1, log: () => {}, onFinal: (words) => void final.push(words), fetch: fetchOne }, KEY);
  const p = await start();
  t.after(() => p.close());
  const send = (name, { signal, at = p } = {}) => fetch(`${at.url}/v1/test`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${KEY}` }, body: JSON.stringify({ model: 'm', name }), signal })
    .then(async (answer) => ({ status: answer.status, text: await answer.text() }), () => ({ left: true }));
  return { p, start, send, asked, cut, told, booked, final, free: (name) => held.get(name)() };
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
