// The processes an agent started, on a Linux host whose kernel keeps no children lists (no CONFIG_PROC_CHILDREN): every
// process's parent is read instead, so the watch under ownTools "refused" still sees what an agent starts and ends the
// run. Where neither can be read, an agent whose own tools are refused is not started.
import { refused } from './fixtures/no-children-list.mjs';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs, { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Worker } from 'node:worker_threads';
import { fakeEvents, fakeRecipe, openSession, scratch, until } from './helpers.mjs';

const { childrenTold, endBelow, keptIn, launchSeen, ownProcesses, pacedLook, startOf } = await import('../dist/host/own-processes.js');
const LINUX = process.platform === 'linux';
const options = { skip: !LINUX && 'reads /proc (Linux)', timeout: 60_000 };
const PRELOAD = new URL('./fixtures/no-children-list.mjs', import.meta.url).href;

/** The lines of a TAP report that say what failed: each failed test, its error, and what was expected and what came, with
 *  the lines under those two (a list's or an object's values). */
function failed(out) {
  let under;
  return out.split('\n').filter((line) => {
    const indent = line.search(/\S/);
    if (under !== undefined && indent > under) return true;
    under = /^\s*(expected|actual):/.test(line) ? indent : undefined;
    return /^\s*(not ok|error:|expected:|actual:)/.test(line);
  }).join('\n');
}

for (const file of ['own-helpers.test.mjs', 'own-tools-refused.test.mjs']) {
  test(`every test of ${file} passes with no children lists`, { ...options, timeout: 240_000 }, async () => {
    const { NODE_TEST_CONTEXT, ...env } = process.env;
    const child = spawn(process.execPath, ['--import', PRELOAD, '--test-reporter=tap', fileURLToPath(new URL(file, import.meta.url))], { env, stdio: ['ignore', 'pipe', 'inherit'] });
    let out = '';
    child.stdout.on('data', (chunk) => (out += chunk));
    const code = await new Promise((resolve) => child.on('close', resolve));
    assert.equal(code, 0, failed(out) || out.slice(-2000));
    assert.match(out, /^# fail 0$/m);
    assert.match(out, /^# pass [1-9]\d+$/m);
  });
}

/** A /proc of its own with no lists: `now` holds each pid's parent, start and state; a pid in `fails` fails its stat's
 *  read with that code. */
function procOf(now, fails = {}) {
  const proc = scratch();
  for (const pid of Object.keys(now)) {
    mkdirSync(join(proc, pid, 'task', pid), { recursive: true });
    writeFileSync(join(proc, pid, 'cmdline'), `p${pid}\0`);
  }
  writeFileSync(join(proc, 'uptime'), '1000.00 1.00\n');
  const read = (path) => {
    const [, pid] = /\/(\d+)\/stat$/.exec(path) ?? [];
    if (pid === undefined) return readFileSync(path, 'utf8');
    if (fails[pid]) throw Object.assign(new Error(fails[pid]), { code: fails[pid] });
    const [parent, start, state = 'S'] = now[pid];
    return `${pid} (a ) b) ${state} ${parent} ${pid} ${pid} 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 ${start} 0 0`;
  };
  return { proc, read, now };
}
const pids = (found) => found.map((p) => p.pid).sort((a, b) => a - b);
const TREE = { 1: [0, 1], 10: [1, 5], 11: [10, 6], 12: [11, 7], 20: [1, 8], 21: [20, 9] };

test('childrenTold: by the lists where they are, by every parent where they are not, and by neither where another user\'s process is hidden', options, () => {
  assert.equal(childrenTold(), 'parents', 'this host, its lists hidden from us');
  const own = String(process.pid);
  const proc = scratch();
  assert.equal(childrenTold(proc), undefined, 'neither');
  mkdirSync(join(proc, '1'));
  writeFileSync(join(proc, '1', 'stat'), '1 (init) S 0 1 1 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 1 0 0');
  assert.equal(childrenTold(proc), 'parents');
  mkdirSync(join(proc, own, 'task', own), { recursive: true });
  writeFileSync(join(proc, own, 'task', own, 'children'), '');
  assert.equal(childrenTold(proc), 'list');
});

test('a child, a grandchild and a kept process whose parent ended are found, each with its parent; no other process is', options, () => {
  const { proc, read } = procOf({ ...TREE, 30: [1, 40], 31: [30, 41] });
  assert.deepEqual(ownProcesses(10, { proc, read, strict: true }).map((p) => [p.pid, p.parent]), [[11, 10], [12, 11]]);
  assert.deepEqual(pids(ownProcesses(10, { proc, read, strict: true, also: [{ pid: 30, start: 40 }] })), [11, 12, 30, 31], 'the kept one, and what is below it');
  assert.deepEqual(pids(ownProcesses(10, { proc, read, strict: true, also: [{ pid: 30, start: 39 }] })), [11, 12], 'its pid another process\'s now');
});

test('a pid another process has taken since the parents were read is not taken for the child that had it', options, () => {
  const { proc, read, now } = procOf({ ...TREE });
  let reads = 0;
  const taken = (path) => {
    // 11 ends after its parent was read, and its pid goes to a process of another's.
    if (path.endsWith('/11/stat') && (reads += 1) === 2) now[11] = [20, 90];
    return read(path);
  };
  assert.deepEqual(pids(ownProcesses(10, { proc, read: taken, strict: true })), []);
  assert.ok(reads >= 2);
});

test('a read that fails is never "nothing runs there": strict throws it, else missed is told; one that ended is let be', options, () => {
  for (const code of ['EMFILE', 'ENFILE', 'ENOMEM', 'EACCES', 'EPERM']) {
    // 21 is no child of 10's, which its unread stat cannot tell.
    const { proc, read } = procOf({ ...TREE }, { 21: code });
    assert.throws(() => ownProcesses(10, { proc, read, strict: true }), { code }, code);
    let missed = 0;
    assert.deepEqual(pids(ownProcesses(10, { proc, read, missed: () => (missed += 1) })), [11, 12]);
    assert.equal(missed, ['EACCES', 'EPERM'].includes(code) ? 0 : 1, `${code}, told`);
  }
  for (const code of ['ENOENT', 'ESRCH']) {
    const { proc, read } = procOf({ ...TREE }, { 21: code });
    assert.deepEqual(pids(ownProcesses(10, { proc, read, strict: true })), [11, 12], `${code}: ended`);
  }
});

test('no file left to list the host\'s processes: strict throws, else missed is told', options, (t) => {
  const { proc, read } = procOf({ ...TREE });
  const real = fs.readdirSync;
  const restore = () => {
    fs.readdirSync = real;
    syncBuiltinESMExports();
  };
  t.after(restore);
  fs.readdirSync = (path, ...rest) => {
    if (path === proc) throw Object.assign(new Error('EMFILE'), { code: 'EMFILE' });
    return real(path, ...rest);
  };
  syncBuiltinESMExports();
  assert.throws(() => ownProcesses(10, { proc, read, strict: true }), { code: 'EMFILE' });
  let missed = 0;
  assert.deepEqual(ownProcesses(10, { proc, read, missed: () => (missed += 1) }), []);
  assert.equal(missed, 1);
});

test('on this host, a child any thread forked is found, and the last look ends a tree whole', options, async (t) => {
  const worker = new Worker("const { spawn } = require('node:child_process'); const c = spawn('sleep', ['30']); require('node:worker_threads').parentPort.postMessage(c.pid); setInterval(() => {}, 1000);", { eval: true });
  t.after(() => worker.terminate());
  const forked = await new Promise((resolve) => worker.once('message', resolve));
  t.after(() => {
    try {
      process.kill(forked, 'SIGKILL');
    } catch {}
  });
  const before = refused.count;
  await until(() => ownProcesses(process.pid, { strict: true }).some((p) => p.pid === forked && p.argv[0] === 'sleep'), 'the thread\'s child to be found');
  assert.ok(refused.count > before, 'the lists were asked for, and not there');
  const root = spawn('/bin/sh', ['-c', 'sh -c "sleep 30 & wait" & wait'], { detached: true, stdio: 'ignore' });
  t.after(() => {
    try {
      process.kill(-root.pid, 'SIGKILL');
    } catch {}
  });
  const tree = await until(() => {
    const below = ownProcesses(root.pid);
    return below.length === 2 && below.some((p) => p.argv[0] === 'sleep') && below;
  }, 'the shell and its sleep');
  const { start, seen } = launchSeen(root.pid);
  endBelow(root.pid, start, seen);
  await until(() => tree.every((p) => startOf(p.pid) !== p.start), 'both to end');
  assert.ok(keptIn(seen).some(({ pid }) => tree.some((p) => p.pid === pid)), 'read below the launch before they were ended');
});

test('pacedLook: a look that takes little runs at every tick, one that takes long at most a quarter of the time', options, () => {
  const looksIn = (took) => {
    let now = 0;
    let looks = 0;
    const tick = pacedLook(() => {
      looks += 1;
      now += took;
    }, { clock: () => now });
    for (let at = 0; at < 10_000; at += 100) {
      now = Math.max(now, at);
      tick();
    }
    return looks;
  };
  assert.equal(looksIn(25), 100, 'every tick');
  assert.equal(looksIn(50), 50, 'each 200 ms');
});

test('(ownTools refused) where neither the lists nor every parent can be read, the agent is not started', options, async (t) => {
  const recipe = fakeRecipe(scratch(), { script: [{ say: 'hello' }], style: 'antigravity' }, { ownTools: 'refused' });
  const real = fs.readFileSync;
  const restore = () => {
    fs.readFileSync = real;
    syncBuiltinESMExports();
  };
  t.after(restore);
  fs.readFileSync = (path, ...rest) => {
    if (path === '/proc/1/stat') throw Object.assign(new Error('EPERM'), { code: 'EPERM' });
    return real(path, ...rest);
  };
  syncBuiltinESMExports();
  const { session } = await openSession(t, recipe, {});
  await session.send('go');
  const end = await session.turnEnd().then((e) => e, (error) => ({ status: 'failed', error: String(error) }));
  restore();
  assert.equal(end.status, 'failed');
  assert.match(String(end.error), /does not tell a process's children.*it is not started/);
  assert.deepEqual(fakeEvents(recipe), [], 'the agent never ran');
});
