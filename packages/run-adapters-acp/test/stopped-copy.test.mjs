// A stop whose turn does not end in time halts the drive while the last copy of the agent's session store is on its way
// to the log. The copy has a bounded window of its own, so the next message loads a session that holds the stopped turn.
// A copy that still does not arrive leaves an older one, which an agent loads as if it were whole: it is not loaded, and
// a new session starts with the conversation so far.
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test as nodeTest } from 'node:test';
import { SESSION_COPY_BEHIND } from '@parcha/agentrun-harness-acp';
import { memorySessionStore } from '@parcha/agentrun-kernel/testing';
import { STOP_COPY_MS } from '../dist/harness.js';
import { fakeEvents, fakeRecipe, openSession, patchFs, scratch, until } from './helpers.mjs';

const test = (name, fn) => nodeTest(name, { timeout: 60_000 }, fn);
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** A writer of `inner` that, once `at.on`, takes `at.ms` for each append and refuses those `at.refuse` names. */
const writerOn = async (inner, at) => {
  const writer = await inner.open('s1');
  const append = async (records) => {
    if (at.on) await wait(at.ms ?? 0);
    if (at.on && at.refuse?.(JSON.stringify(records))) throw new Error('the store is away');
    return writer.append(records);
  };
  return new Proxy(writer, { get: (of, key) => (key === 'append' ? append : typeof of[key] === 'function' ? of[key].bind(of) : of[key]) });
};

/** One claim that is stopped during our tool's call, `at` the store's state from the stop on. */
const stopped = async (t, at, earlier = []) => {
  const dir = scratch();
  const countFile = join(dir, 'events.jsonl');
  const store = memorySessionStore();
  const logs = [];
  let calls = 0;
  const slow = { name: 'slow', description: 'Runs until told to stop.', inputSchema: { type: 'object', properties: {} }, replay: 'never', call: (_args, context) => (calls++, new Promise((_, reject) => context.signal?.addEventListener('abort', () => reject(new Error('stopped')), { once: true }))) };
  const claim = async (script, writer) => openSession(t, fakeRecipe(dir, { script, countFile, askMcp: false }), { store, tools: [slow], writer, options: { log: (message, fields) => logs.push({ message, fields }) } });
  for (const words of earlier) {
    const { session } = await claim([{ say: 'noted' }, { say: 'noted' }]);
    await session.send(words);
    assert.equal((await session.turnEnd()).status, 'completed');
    await session.close();
  }
  const { session } = await claim([...earlier.map(() => ({ say: 'noted' })), { call: 'slow' }, { say: 'never' }], await writerOn(store, at));
  await session.send('the word is heron');
  session.turnEnd().catch(() => undefined);
  await until(() => calls === 1, 'the call');
  if (at.moves) {
    // A SQLite store beside the agent's session file, its WAL begun again between any two reads of it.
    const store = join(fakeEvents({ countFile }).findLast((e) => e.type === 'start').home, '.fake-acp', 'sessions', 'store.db');
    for (const file of [store, `${store}-wal`]) writeFileSync(file, Buffer.alloc(64));
    let salt = 0;
    patchFs(t, 'readFileSync', (read) => (path, ...rest) => (at.on && path === `${store}-wal` ? Buffer.alloc(64, ++salt) : read(path, ...rest)));
  }
  at.on = true;
  // The timers of the copy's window still set once the session is closed: each would keep this process up.
  const left = new Set();
  const [set, clear] = [globalThis.setTimeout, globalThis.clearTimeout];
  globalThis.setTimeout = (run, ms, ...rest) => {
    const timer = set(run, ms, ...rest);
    if (ms === STOP_COPY_MS) left.add(timer);
    return timer;
  };
  globalThis.clearTimeout = (timer) => (left.delete(timer), clear(timer));
  t.after(() => void ([globalThis.setTimeout, globalThis.clearTimeout] = [set, clear]));
  await session.interrupt();
  at.on = false;
  assert.equal(session.state, 'open_turn');
  await session.close();
  assert.equal(left.size, 0, 'no timer of the window is left');
  [globalThis.setTimeout, globalThis.clearTimeout] = [set, clear];
  const settled = await claim([]);
  await settled.session.settleOpenTurn();
  await settled.session.close();
  const next = await claim(Array.from({ length: 9 }, () => ({ say: 'done' })));
  await next.session.send('what was the word?');
  const end = await next.session.turnEnd();
  await next.session.close();
  assert.equal(end.status, 'completed', end.error);
  const events = fakeEvents({ countFile });
  return { logs, asked: events.filter((e) => e.type === 'prompt' && e.text.join('\n').includes('what was the word?')).length, calls: () => calls, notices: next.events.filter((e) => e.type === 'notice').map((e) => e.text), opened: events.filter((e) => e.type === 'new' || e.type === 'load').at(-1).type, prompt: events.filter((e) => e.type === 'prompt').at(-1).text.join('\n') };
};
const times = (text, words) => text.split(words).length - 1;

test('a store slow at the stop: the last copy arrives in its own window, and the next message loads a session that holds the stopped turn', async (t) => {
  const { logs, opened, prompt, notices, calls } = await stopped(t, { ms: 900 });
  assert.ok(logs.some((l) => l.message === 'acp: a stopped turn did not end in time; its last copy was kept' && l.fields.waitedMs === 3_000), JSON.stringify(logs.map((l) => l.message)));
  assert.equal(opened, 'load');
  assert.equal(times(prompt, 'heron'), 0, 'its session holds it: not told again');
  assert.deepEqual(notices.filter((text) => text === SESSION_COPY_BEHIND), []);
  assert.equal(calls(), 1, 'the stopped call never ran again');
});

const refused = { refuse: (records) => records.includes('acp.state') };
for (const [what, at, earlier] of [
  ['a last copy the store refuses', refused, []],
  ['a last copy the store refuses, after a turn that was kept', refused, ['the colour is teal']],
  ["a last copy without the agent's SQLite store, which kept moving", { moves: true, ms: 2_000 }, []],
]) {
  test(`${what}: the older one is not loaded, a new session has the conversation so far, once, and the run says so`, async (t) => {
    const { asked, logs, opened, prompt, notices, calls } = await stopped(t, { ...at }, earlier);
    assert.equal(opened, 'new');
    for (const words of ['the word is heron', ...earlier]) assert.equal(times(prompt, words), 1, words);
    assert.match(prompt, /slow\(\{\}\), call .*(interrupted|failed|never ended)/, 'it reads how the stopped call ended');
    assert.deepEqual(notices.filter((text) => text === SESSION_COPY_BEHIND), [SESSION_COPY_BEHIND]);
    assert.ok(logs.some((l) => /older than the last message sent to it/.test(l.message)));
    if (at.moves) assert.ok(logs.some((l) => l.message === 'acp: a stopped turn did not end in time, and its last copy was not kept'), JSON.stringify(logs.map((l) => l.message)));
    assert.equal(calls(), 1, 'the stopped call never ran again');
    assert.equal(asked, 1, 'the message is asked once');
  });
}
