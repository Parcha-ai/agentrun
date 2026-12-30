// Whether a process is known to have no running child (host/childless.ts): only a proof says yes.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { describe, test } from 'node:test';
import { childless, childOf } from '../dist/host/childless.js';

const line = (pid, state, ppid, start = 7) => `${pid} (a (b) c) ${[state, ppid, ...Array(17).fill(0), start].join(' ')} 0`;
const error = (code) => Object.assign(new Error(code), { code });
/** A process table whose entries are texts, errors, or functions of how often each was read. */
const table = (entries) => {
  const reads = {};
  return { pids: async () => Object.keys(entries).map(Number), stat: async (pid) => {
    const entry = entries[pid];
    const value = typeof entry === 'function' ? entry(reads[pid] = (reads[pid] ?? 0) + 1) : entry;
    if (value === undefined) throw error('ENOENT');
    if (value instanceof Error) throw value;
    return value;
  } };
};
const PARENT = line(10, 'S', 1);

describe('a process known to have no running child', () => {
  for (const [what, entries, expected] of [
    ['no child', { 10: PARENT, 11: line(11, 'S', 1) }, true],
    ['a child that exited and is not reaped', { 10: PARENT, 11: line(11, 'Z', 10) }, true],
    ['a child gone while it is read', { 10: PARENT, 11: undefined }, true],
    ['a child that runs', { 10: PARENT, 11: line(11, 'S', 10) }, false],
    ['a child that ends within the wait', { 10: PARENT, 11: (n) => line(11, n < 3 ? 'S' : 'Z', 10) }, true],
    ['one that exited and one that runs', { 10: PARENT, 11: line(11, 'Z', 10), 12: line(12, 'S', 10) }, false],
    ['a process that may not be read', { 10: PARENT, 11: error('EACCES') }, false],
    ['a stat that is not one', { 10: PARENT, 11: 'nothing' }, false],
    ['the parent gone', {}, false],
    ['the parent exited', { 10: line(10, 'Z', 1) }, false],
    ["the parent's pid given to another process meanwhile", { 10: (n) => line(10, 'S', 1, n < 3 ? 7 : 8) }, false],
  ]) test(`${what}: ${expected}`, async () => assert.equal(await childless(10, 60, table(entries)), expected));

  test("the kernel's list says a child is there, never that none is", async () => {
    const running = { ...table({ 10: PARENT, 11: line(11, 'S', 10) }) };
    assert.equal(await childless(10, 20, { ...running, listed: async () => [] }), false, 'a child the list missed');
    let whole = 0;
    assert.equal(await childless(10, 20, { ...running, listed: async () => [11], pids: async () => { whole += 1; return []; } }), false);
    assert.equal(whole, 0, 'the machine is not read whole while a child is listed');
    assert.equal(await childless(10, 20, { ...table({ 10: PARENT }), listed: async () => { throw error('ENOENT'); } }), true, 'no list kept: read whole');
  });

  /** A child that runs until it is read a second time, whose first reading comes back `ms` late; `looks`: how many were begun. */
  const slow = (ms, then) => {
    const it = { looks: 0, listed: async () => [], pids: async () => { it.looks += 1; return [10, 11]; }, stat: async (pid) => {
      if (pid === 10) return PARENT;
      if (it.looks > 1) return line(11, then, 10);
      await new Promise((resolve) => setTimeout(resolve, ms));
      return line(11, 'S', 10);
    } };
    return it;
  };
  test('a look that began within the wait and comes back after it is not the last: the child it saw has ended since', async () => {
    const seen = slow(80, 'Z');
    assert.equal(await childless(10, 20, seen), true);
    assert.equal(seen.looks, 2);
  });
  test('one look begins after the wait, and what it sees is said', async () => {
    const seen = slow(80, 'S');
    assert.equal(await childless(10, 20, seen), false);
    assert.equal(seen.looks, 2);
    const { childOf } = await import('../dist/host/childless.js');
    assert.equal(await childOf(10, 0, slow(0, 'S')), 'running');
    assert.equal(await childOf(10, 0, table({ 10: PARENT, 11: error('EACCES') })), 'unknown', 'a look that failed');
    assert.equal(await childOf(10, 0, { pids: () => new Promise(() => {}), stat: async () => PARENT }, 30), 'unknown', 'a look that does not come back');
  });

  test('the real process table: false while a child runs, true once it is killed', { skip: process.platform !== 'linux' && 'no /proc here' }, async () => {
    const parent = spawn(process.execPath, ['-e', "const c = require('child_process').spawn('sleep', ['60']); c.on('exit', () => console.log('ended')); console.log(c.pid); setInterval(() => {}, 1e6)"], { stdio: ['ignore', 'pipe', 'inherit'] });
    try {
      const [said] = await once(parent.stdout, 'data');
      assert.equal(await childless(parent.pid, 50), false);
      process.kill(Number(String(said).trim()), 'SIGKILL');
      assert.equal(await childless(parent.pid), true);
    } finally {
      parent.kill('SIGKILL');
    }
  });
});

describe('sharing a whole process table read', () => {
  // Capture the pids at the start of each read. Hold only the first, so a concurrent read is visible.
  function held(entries = { 10: PARENT }) {
    const started = Promise.withResolvers();
    const first = Promise.withResolvers();
    return {
      ...table(entries), looks: 0, started: started.promise, first,
      async pids() {
        const pids = Object.keys(entries).map(Number);
        if (++this.looks === 1) {
          started.resolve();
          await first.promise;
        }
        return pids;
      },
    };
  }

  test('twelve questions together read the table once', async () => {
    const seen = held();
    const answers = Promise.all(Array.from({ length: 12 }, () => childOf(10, 0, seen)));
    await seen.started;
    seen.first.resolve();
    assert.deepEqual(await answers, Array(12).fill('none'));
    assert.equal(seen.looks, 1);
  });

  test('eleven questions during a read share the next read', async () => {
    const seen = held();
    const early = childOf(10, 0, seen);
    await seen.started;
    const later = Promise.all(Array.from({ length: 11 }, () => childOf(10, 0, seen)));
    await new Promise(setImmediate);
    const during = seen.looks;
    seen.first.resolve();
    assert.equal(await early, 'none');
    assert.deepEqual(await later, Array(11).fill('none'));
    assert.equal(during, 1);
    assert.equal(seen.looks, 2);
  });

  test('a child born after a read began is seen by a later question', async () => {
    const entries = { 10: PARENT };
    const seen = held(entries);
    const early = childOf(10, 0, seen);
    await seen.started;
    entries[11] = line(11, 'S', 10);
    const later = childOf(10, 0, seen);
    await new Promise(setImmediate);
    const during = seen.looks;
    seen.first.resolve();
    assert.equal(await early, 'none');
    assert.equal(await later, 'running');
    assert.equal(during, 1);
    assert.equal(seen.looks, 2);
  });

  test('two parents find their own children in the same read', async () => {
    const seen = held({ 10: PARENT, 11: line(11, 'S', 10), 12: line(12, 'S', 1) });
    const answers = Promise.all([childOf(10, 0, seen), childOf(12, 0, seen)]);
    await seen.started;
    seen.first.resolve();
    assert.deepEqual(await answers, ['running', 'none']);
    assert.equal(seen.looks, 1);
  });

  test('a failed read answers only its own questions with unknown', async () => {
    const seen = held();
    const answers = Promise.all([childOf(10, 0, seen), childOf(10, 0, seen)]);
    await seen.started;
    const later = childOf(10, 0, seen);
    await new Promise(setImmediate);
    seen.first.reject(error('EACCES'));
    assert.deepEqual(await answers, ['unknown', 'unknown']);
    assert.equal(await later, 'none');
    assert.equal(seen.looks, 2);
  });

  test('a read that never returns does not hold up a later question', async () => {
    const seen = held();
    const answers = await Promise.all([childOf(10, 0, seen, 30), childOf(10, 0, seen, 30)]);
    assert.deepEqual(answers, ['unknown', 'unknown']);
    assert.equal(await childOf(10, 0, seen, 1000), 'none');
    assert.equal(seen.looks, 2);
  });
});
