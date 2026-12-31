// One answer's calls take their tool slot in the order the model made them (call-line.ts), whatever order Codex asks for
// them in: each waits in line for its own line in the log. What the line may not do: hold the calls behind one whose line
// never comes for longer than one bound, run a call after a stop, run one twice after its runner is lost, or make one
// thread's calls wait for another's.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { memorySessionStore } from '@parcha/agentrun-kernel/testing';
import { codexAdapter } from '@parcha/agentrun-harness-codex';
import { BARRIER_WAIT_MS } from '../dist/barrier.js';
import { AppServer } from '../dist/app-server.js';
import { ARRIVAL_WAIT_MS } from '../dist/call-line.js';
import { Children } from '../dist/children.js';
import { CLASSIC, CODE, lookupBy, ROOT as MAIN, skip, spawn, until, words, world } from './children-world.mjs';
import { STAND_IN } from './stand-in.mjs';

process.env.AGENTRUN_CODEX_STANDIN = '1';
const ROOT = mkdtempSync(join(tmpdir(), 'agentrun-codex-in-line-'));
after(() => rmSync(ROOT, { recursive: true, force: true }));
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** A session whose first answer asks `do` once per entry of `calls`, on the stand-in. `during(name, claim)`: what a call does.
 *  `held`: the calls' lines are written once the row calls `letLinesGo`, not `lagMs` after. */
function line(t, calls, lagMs, { during = async () => {}, next = [], replay = 'never', gate = async () => 'allow', held = false } = {}) {
  const dir = mkdtempSync(join(ROOT, 't-'));
  const file = join(dir, 'script.json');
  writeFileSync(file, JSON.stringify([`together ${JSON.stringify(calls.map(({ name, ...one }) => ({ tool: 'do', ...one, args: { name } })))}`, ...next]));
  const adapter = codexAdapter({
    model: 'luna-test',
    provider: { origin: 'https://provider.invalid', credential: () => 'provider-secret' },
    price: () => 0,
    sessionsDir: join(dir, 'sessions'),
    standIn: { command: process.execPath, args: [STAND_IN], env: { FAKE_CODEX_SCRIPT: file, FAKE_CODEX_LAG_MS: String(lagMs), ...(held ? { FAKE_CODEX_LINES_HELD: join(dir, 'lines-go') } : {}) } },
  });
  const w = { ran: [], store: memorySessionStore(), claims: 0, letLinesGo: () => writeFileSync(join(dir, 'lines-go'), '') };
  w.open = async ({ signal = new AbortController().signal, writer = (one) => one } = {}) => {
    const claim = (w.claims += 1);
    const tool = { name: 'do', description: 'Do it.', inputSchema: { type: 'object', properties: { name: { type: 'string' } } }, replay, call: async ({ name }) => { w.ran.push(`${claim}:${name}`); await during(name, claim); return { text: `did ${name}` }; } };
    const session = await adapter.open({ key: 's1', label: 'root', system: [], tools: [tool], context: 'fresh' }, { writer: writer(await w.store.open('s1')), models: { beforeRequest: async () => ({ turn: 0 }), afterRequest: async () => {} }, signal, onEvent: () => {}, ...(gate ? { gate } : {}) });
    t.after(() => session.close());
    return session;
  };
  return w;
}
const THREE = [{ name: 'one' }, { name: 'two', after: 60 }, { name: 'three', after: 60 }];

for (const lagMs of [160, 360, 760]) test(`two calls of one tool are not swapped (their lines ${lagMs} ms late)`, { timeout: 60_000 }, async (t) => {
  const w = line(t, [{ name: 'one' }, { name: 'two', after: 60 }], lagMs);
  const session = await w.open();
  await session.send('go');
  assert.equal((await session.turnEnd()).status, 'completed');
  assert.deepEqual(w.ran, ['1:one', '1:two']);
});

for (const [what, calls, ran] of [
  ['two, the second first', [{ name: 'one', at: 60 }, { name: 'two', at: 0 }], ['1:one', '1:two']],
  ['three, the last first', [{ name: 'one', at: 60 }, { name: 'two', at: 120 }, { name: 'three', at: 0 }], ['1:one', '1:two', '1:three']],
]) for (const lagMs of [0, 200]) test(`calls Codex asks for in another order than the model made them (${what}; their lines ${lagMs} ms late) run in the model's`, { timeout: 60_000 }, async (t) => {
  const w = line(t, calls, lagMs);
  const session = await w.open();
  await session.send('go');
  assert.equal((await session.turnEnd()).status, 'completed');
  assert.deepEqual(w.ran, ran);
});

test("calls that need no look at the log first (they may run again, and no host asks about them) run in the model's order too", { timeout: 60_000 }, async (t) => {
  const w = line(t, [{ name: 'one', at: 60 }, { name: 'two', at: 0 }], 0, { replay: 'safe', gate: false });
  const session = await w.open();
  await session.send('go');
  assert.equal((await session.turnEnd()).status, 'completed');
  assert.deepEqual(w.ran, ['1:one', '1:two']);
});

test('an earlier call that comes after the bound: the later one has gone in, and each runs once', { timeout: 60_000 }, async (t) => {
  const w = line(t, [{ name: 'one', at: 2 * ARRIVAL_WAIT_MS }, { name: 'two', at: 0 }], 0);
  const session = await w.open();
  await session.send('go');
  assert.equal((await session.turnEnd()).status, 'completed');
  assert.deepEqual(w.ran, ['1:two', '1:one']);
});

test('earlier calls that never come hold the ones behind them for one bound together, once', { timeout: 60_000 }, async (t) => {
  const at = [];
  const w = line(t, [{ name: 'one', asked: false }, { name: 'two', asked: false }, { name: 'three', at: 0 }, { name: 'four', at: 0 }], 0, { during: async () => void at.push(Date.now()) });
  const session = await w.open();
  const begun = Date.now();
  await session.send('go');
  assert.equal((await session.turnEnd()).status, 'completed');
  assert.deepEqual(w.ran, ['1:three', '1:four']);
  assert.ok(at[0] - begun >= ARRIVAL_WAIT_MS * 0.9, `it waited: ${at[0] - begun} ms`);
  assert.ok(at[1] - at[0] < ARRIVAL_WAIT_MS / 2, `the next one did not wait again: ${at[1] - at[0]} ms`);
});

test('a call Codex answers itself (a tool of its own, arguments that are no JSON) is not waited for', { timeout: 60_000 }, async (t) => {
  let at;
  let asked;
  const w = line(t, [{ name: 'one', tool: 'shell', asked: false }, { name: 'two', raw: '{"name": ', asked: false }, { name: 'three', at: 0 }], 0, { during: async () => void (at = Date.now()) });
  const session = await w.open();
  asked = Date.now();
  await session.send('go');
  assert.equal((await session.turnEnd()).status, 'completed');
  assert.deepEqual(w.ran, ['1:three']);
  assert.ok(at - asked < ARRIVAL_WAIT_MS * 0.8, `no wait: ${at - asked} ms`);
});

test('a stop while a call waits for an earlier one: the turn ends, and neither runs', { timeout: 60_000 }, async (t) => {
  const w = line(t, [{ name: 'one', at: 2 * ARRIVAL_WAIT_MS }, { name: 'two', at: 0 }], 0);
  const session = await w.open();
  await session.send('go');
  await sleep(ARRIVAL_WAIT_MS / 2);
  await session.interrupt();
  assert.equal((await session.turnEnd()).status, 'interrupted');
  await sleep(2 * ARRIVAL_WAIT_MS);
  assert.deepEqual(w.ran, []);
});

test('a runner lost while a call waits for an earlier one: the next one runs each once, in order', { timeout: 60_000 }, async (t) => {
  const w = line(t, [{ name: 'one', asked: false }, { name: 'two', at: 0 }], 0);
  let lost = false;
  const gone = new AbortController();
  const a = await w.open({ signal: gone.signal, writer: (one) => ({ key: one.key, read: () => one.read(), sync: () => one.sync(), append: (records) => (lost ? Promise.reject(new Error('the claim is lost')) : one.append(records)) }) });
  await a.send('go');
  await sleep(500);
  lost = true;
  gone.abort();
  await a.close().catch(() => {});
  assert.deepEqual(w.ran, []);
  const b = await w.open();
  assert.equal(b.state, 'open_turn');
  await b.recover();
  assert.equal((await b.turnEnd()).status, 'completed');
  assert.deepEqual(w.ran, ['2:one', '2:two']);
});

test('calls whose lines never come wait out one bound together, are not run, and the one behind them runs', { timeout: 90_000 }, async (t) => {
  const w = line(t, [{ name: 'one', line: false }, { name: 'two', line: false }, { name: 'three' }], 0);
  const session = await w.open();
  const begun = Date.now();
  await session.send('go');
  await until(() => w.ran.length > 0, 60_000);
  assert.ok(Date.now() - begun < 2 * BARRIER_WAIT_MS, `one bound for both, not one each: ${Date.now() - begun} ms`);
  assert.equal((await session.turnEnd()).status, 'completed');
  assert.deepEqual(w.ran, ['1:three']);
});

test('a log that takes no more writes while calls wait in line: the turn ends, and none of them runs', { timeout: 60_000 }, async (t) => {
  const w = line(t, THREE, 600);
  let broken = false;
  const session = await w.open({ writer: (one) => ({ key: one.key, read: () => one.read(), sync: () => (broken ? Promise.reject(new Error('the log is gone')) : one.sync()), append: (records) => (broken ? Promise.reject(new Error('the log is gone')) : one.append(records)) }) });
  await session.send('go');
  await sleep(300);
  broken = true;
  const end = await session.turnEnd().catch((error) => ({ status: 'failed', error }));
  assert.notEqual(end.status, 'completed');
  await sleep(1_000);
  assert.deepEqual(w.ran, []);
});

test('a stop while calls wait in line: the turn ends at once, and none of them runs, then or on the next message', { timeout: 60_000 }, async (t) => {
  const w = line(t, THREE, 3_000, { next: ['after the stop'] });
  const session = await w.open();
  await session.send('go');
  await sleep(600);
  const stopped = Date.now();
  await session.interrupt();
  assert.equal((await session.turnEnd()).status, 'interrupted');
  assert.ok(Date.now() - stopped < BARRIER_WAIT_MS, 'the stop did not wait out the bound');
  await sleep(3_500);
  assert.deepEqual(w.ran, [], 'their lines came, and they did not run');
  await session.send('after the stop');
  assert.equal((await session.turnEnd()).status, 'completed');
  assert.deepEqual(w.ran, []);
});

for (const [when, lagMs, first] of [['the first one runs', 160, ['1:one']], ['all of them wait', 0, []]]) test(`a runner lost while ${when}: the next one runs each call at most once, in order`, { timeout: 60_000 }, async (t) => {
  let lost = false;
  const w = line(t, THREE, lagMs, { held: !first.length, during: (_name, claim) => (claim === 1 ? new Promise(() => {}) : undefined) });
  // The calls Codex has asked this process for.
  const plain = AppServer.prototype.answer;
  t.after(() => { AppServer.prototype.answer = plain; });
  let asked = 0;
  AppServer.prototype.answer = function (request) {
    if (request.method === 'item/tool/call') asked += 1;
    return plain.call(this, request);
  };
  const gone = new AbortController();
  const a = await w.open({ signal: gone.signal, writer: (one) => ({ key: one.key, read: () => one.read(), sync: () => one.sync(), append: (records) => (lost ? Promise.reject(new Error('the claim is lost')) : one.append(records)) }) });
  await a.send('go');
  // All of them wait: each has been asked for, and no line is written until the runner is lost.
  if (first.length) {
    await until(() => w.ran.length === first.length);
    await sleep(600);
  } else await until(() => asked === THREE.length);
  lost = true;
  gone.abort();
  await a.close().catch(() => {});
  w.letLinesGo();
  assert.deepEqual(w.ran, first);
  const b = await w.open();
  assert.equal(b.state, 'open_turn');
  await b.recover();
  assert.equal((await b.turnEnd()).status, 'completed');
  // Codex asked for the two behind the first, and their lines are in the log: they are run, in its order. Without its line
  // in the log a call is none the next runner knows of.
  assert.deepEqual(w.ran, first.length ? ['1:one', '2:two', '2:three'] : []);
});

test("a sub-agent's call that waits for its line holds neither the main thread's call nor another sub-agent's", { skip, timeout: 90_000 }, async (t) => {
  const plain = Children.prototype.barrier;
  t.after(() => { Children.prototype.barrier = plain; });
  let holds;
  const w = world(t, CLASSIC, async (who, k) => {
    if (who === MAIN) return k === 0 ? [spawn('a'), spawn('b'), lookupBy(CLASSIC, 'main')] : [words('done')];
    return k === 0 ? [lookupBy(CLASSIC, who)] : [words(`${who} done`)];
  });
  Children.prototype.barrier = async function (child, callId) {
    holds ??= child;
    if (holds === child) await until(() => w.ran.length >= 2, 30_000);
    return plain.call(this, child, callId);
  };
  const session = await w.open_();
  await session.send('go');
  await until(() => w.ran.length === 3, 60_000);
  assert.ok(w.ran.slice(0, 2).includes('main'), `the main thread's call ran while a sub-agent's waited: ${w.ran}`);
  assert.equal(new Set(w.ran).size, 3, 'each once');
});

test("a sub-agent's second call reaches the host first: it waits for its own thread's first one, and the main thread's call for neither", { skip, timeout: 90_000 }, async (t) => {
  const plain = AppServer.prototype.answer;
  t.after(() => { AppServer.prototype.answer = plain; });
  const come = new Set();
  const w = world(t, CLASSIC, async (who, k) => {
    if (who === MAIN) return k === 0 ? [spawn('a'), lookupBy(CLASSIC, 'main')] : [words('done')];
    return k === 0 ? [lookupBy(CLASSIC, 'a1'), lookupBy(CLASSIC, 'a2')] : [words('a done')];
  });
  AppServer.prototype.answer = async function (request) {
    const said = request.method === 'item/tool/call' ? JSON.stringify(request.params.arguments) : '';
    for (const name of ['main', 'a2']) if (said.includes(name)) come.add(name);
    if (said.includes('main')) await until(() => come.has('a2'));
    if (said.includes('a1')) await until(() => come.has('a2') && w.ran.length > 0).then(() => sleep(100));
    return plain.call(this, request);
  };
  const session = await w.open_();
  await session.send('go');
  await until(() => w.ran.length === 3, 60_000);
  assert.deepEqual(w.ran, ['main', 'a1', 'a2']);
});

// The script yielded, so its thread has gone on to a call of its own, which waits for its line.
test("a script's call does not stand in line behind its thread's own", { skip, timeout: 90_000 }, async (t) => {
  const plain = Children.prototype.barrier;
  t.after(() => { Children.prototype.barrier = plain; });
  const waiting = [];
  const script = `// @exec: {"yield_time_ms": 100}\nawait tools.lookup({ q: 'slow' }); text(await tools.lookup({ q: 'nested' }));`;
  const w = world(t, CODE, async (who, k) => {
    if (who === MAIN) return k === 0 ? [spawn('a')] : [words('done')];
    return [[{ type: 'custom_tool_call', name: 'exec', input: script }], [lookupBy(CLASSIC, 'direct')]][k] ?? [words(`${who} done`)];
  }, { call: async (args) => { if ((args.q ?? args) === 'slow') await until(() => waiting.length > 0); return 'found'; } });
  Children.prototype.barrier = async function (child, callId) {
    waiting.push(callId);
    await until(() => w.ran.includes('nested'));
    return plain.call(this, child, callId);
  };
  const session = await w.open_();
  await session.send('go');
  await until(() => w.ran.length === 3, 60_000);
  assert.deepEqual(w.ran, ['slow', 'nested', 'direct']);
});
