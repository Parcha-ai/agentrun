// One answer's calls take their tool slot in the order Codex asked for them (harness.ts Lane.entry): each waits in line for
// its own line in the log. What the line may not do: hold the calls behind one whose line never comes for longer than one
// bound, run a call after a stop, run one twice after its runner is lost, or make one thread's calls wait for another's.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { memorySessionStore } from '@parcha/agentrun-kernel/testing';
import { codexAdapter } from '@parcha/agentrun-harness-codex';
import { BARRIER_WAIT_MS } from '../dist/barrier.js';
import { Children } from '../dist/children.js';
import { CLASSIC, CODE, lookupBy, ROOT as MAIN, skip, spawn, until, words, world } from './children-world.mjs';
import { STAND_IN } from './stand-in.mjs';

process.env.AGENTRUN_CODEX_STANDIN = '1';
const ROOT = mkdtempSync(join(tmpdir(), 'agentrun-codex-in-line-'));
after(() => rmSync(ROOT, { recursive: true, force: true }));
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** A session whose first answer asks `do` once per entry of `calls`, on the stand-in. `during(name, claim)`: what a call does. */
function line(t, calls, lagMs, { during = async () => {}, next = [] } = {}) {
  const dir = mkdtempSync(join(ROOT, 't-'));
  const file = join(dir, 'script.json');
  writeFileSync(file, JSON.stringify([`together ${JSON.stringify(calls.map(({ name, ...one }) => ({ ...one, tool: 'do', args: { name } })))}`, ...next]));
  const adapter = codexAdapter({
    model: 'luna-test',
    provider: { origin: 'https://provider.invalid', credential: () => 'provider-secret' },
    price: () => 0,
    sessionsDir: join(dir, 'sessions'),
    standIn: { command: process.execPath, args: [STAND_IN], env: { FAKE_CODEX_SCRIPT: file, FAKE_CODEX_LAG_MS: String(lagMs) } },
  });
  const w = { ran: [], store: memorySessionStore(), claims: 0 };
  w.open = async ({ signal = new AbortController().signal, writer = (one) => one } = {}) => {
    const claim = (w.claims += 1);
    const tool = { name: 'do', description: 'Do it.', inputSchema: { type: 'object', properties: { name: { type: 'string' } } }, replay: 'never', call: async ({ name }) => { w.ran.push(`${claim}:${name}`); await during(name, claim); return { text: `did ${name}` }; } };
    const session = await adapter.open({ key: 's1', label: 'root', system: [], tools: [tool], context: 'fresh' }, { writer: writer(await w.store.open('s1')), models: { beforeRequest: async () => ({ turn: 0 }), afterRequest: async () => {} }, signal, onEvent: () => {}, gate: async () => 'allow' });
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

for (const [when, lagMs, first] of [['the first one runs', 160, ['1:one']], ['all of them wait', 3_000, []]]) test(`a runner lost while ${when}: the next one runs each call at most once, in order`, { timeout: 60_000 }, async (t) => {
  let lost = false;
  const w = line(t, THREE, lagMs, { during: (_name, claim) => (claim === 1 ? new Promise(() => {}) : undefined) });
  const gone = new AbortController();
  const a = await w.open({ signal: gone.signal, writer: (one) => ({ key: one.key, read: () => one.read(), sync: () => one.sync(), append: (records) => (lost ? Promise.reject(new Error('the claim is lost')) : one.append(records)) }) });
  await a.send('go');
  if (first.length) await until(() => w.ran.length === first.length);
  await sleep(600);
  lost = true;
  gone.abort();
  await a.close().catch(() => {});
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
