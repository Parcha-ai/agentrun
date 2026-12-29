// The drive's two bounded waits, a stop's for the turn's end and the close's for the agent's exit: a wait the other side
// ends in time leaves no timer set (each would keep this process up), and one it does not end is over at its limit.
import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test as nodeTest } from 'node:test';
import { pathToFileURL } from 'node:url';
import { FAKE, fakeEvents, fakeRecipe, openSession, scratch, until } from './helpers.mjs';

const test = (name, fn) => nodeTest(name, { timeout: 60_000 }, fn);
const INTERRUPT_MS = 3_000;
const EXIT_WAIT_MS = 5_000;

/** What became of each timer of `ms` that the wait in `caller` (a function of harness.js) set while `run()` ran: "set"
 *  while it still is, "cleared" or "fired". Other timers of that length are told apart by the stack they were set from:
 *  the wait's helper, called by `caller` itself or by the unnamed function in it. */
async function timersOf(caller, ms, run) {
  const wait = new RegExp(`^ +at (?:sleep|settledWithin) \\(.*/dist/harness\\.js:.*\\n(?: +at (?:file:)?/\\S+/dist/harness\\.js:.*\\n)? +at (?:\\S+\\.)?${caller} .*/dist/harness\\.js:`, 'm');
  const noted = new Map();
  const [set, clear] = [globalThis.setTimeout, globalThis.clearTimeout];
  globalThis.setTimeout = (fire, after, ...rest) => {
    const timer = set((...args) => (noted.has(timer) && noted.set(timer, 'fired'), fire(...args)), after, ...rest);
    if (after === ms && wait.test(new Error().stack)) noted.set(timer, 'set');
    return timer;
  };
  globalThis.clearTimeout = (timer) => {
    if (noted.get(timer) === 'set') noted.set(timer, 'cleared');
    clear(timer);
  };
  try {
    await run();
    return [...noted.values()];
  } finally {
    [globalThis.setTimeout, globalThis.clearTimeout] = [set, clear];
  }
}

test('a stop whose turn ends in time leaves no timer of its wait set', async (t) => {
  const recipe = fakeRecipe(scratch(), { script: [{ hang: true }] });
  const { session } = await openSession(t, recipe);
  await session.send('go');
  await until(() => fakeEvents(recipe).some((event) => event.type === 'hang'), 'the agent waiting');
  assert.deepEqual(await timersOf('interrupt', INTERRUPT_MS, () => session.interrupt()), ['cleared']);
  assert.equal((await session.turnEnd()).status, 'interrupted');
});

test('a close whose agent exits in time leaves no timer of its wait set', async (t) => {
  const { session } = await openSession(t, fakeRecipe(scratch(), { script: [{ say: 'done' }] }));
  await session.send('go');
  assert.equal((await session.turnEnd()).status, 'completed');
  assert.deepEqual(await timersOf('dispose', EXIT_WAIT_MS, () => session.close()), ['cleared']);
});

test('a close whose agent is not read to its end in time is over at its limit', async (t) => {
  // A process in a group of its own keeps the agent's stderr open past the kill: the agent's exit is not told meanwhile.
  const dir = scratch();
  const [holder, launcher] = [join(dir, 'holder.pid'), join(dir, 'launcher.mjs')];
  writeFileSync(launcher, `import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
const held = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60_000)'], { detached: true, stdio: ['ignore', 'ignore', 'inherit'] });
writeFileSync(${JSON.stringify(holder)}, String(held.pid));
await import(${JSON.stringify(pathToFileURL(FAKE).href)});
`);
  const recipe = fakeRecipe(dir, { script: [{ say: 'done' }] });
  const { session } = await openSession(t, { ...recipe, args: [launcher, recipe.args[1]] });
  t.after(() => existsSync(holder) && process.kill(Number(readFileSync(holder, 'utf8')), 'SIGKILL'));
  await session.send('go');
  assert.equal((await session.turnEnd()).status, 'completed');
  assert.deepEqual(await timersOf('dispose', EXIT_WAIT_MS, () => session.close()), ['fired']);
  assert.ok(process.kill(Number(readFileSync(holder, 'utf8')), 0), 'its stderr was still held open');
});
