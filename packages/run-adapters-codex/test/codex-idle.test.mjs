// Codex that goes quiet in an open turn with nothing out fails the turn, saying so, instead of holding it open until the
// caller gives up on the run. Nothing out: no model request at the proxy, no tool call (a request of Codex's to the harness)
// or command running, no script with the code-mode host. Quiet: no notification, no request and no rollout line for
// CODEX_IDLE_MS. The turn is interrupted; a Codex that does not end it on the interrupt has it ended by the harness after
// CODEX_IDLE_GRACE_MS. A tool's answer Codex dropped leaves the call's item open, and that is not work out. The controls: a
// tool call that runs past the bound, a command open past it, Codex writing its rollout and saying nothing, and a turn that
// ends inside the bound, are left alone.
// On the stand-in app-server (fake-app-server.mjs): no key, no network, no Codex. Time is the adapter's idle clock, which the
// test moves.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test as nodeTest } from 'node:test';
import { fileURLToPath } from 'node:url';
import { memorySessionStore } from '@parcha/agentrun-kernel/testing';
import { codexAdapter } from '@parcha/agentrun-harness-codex';
import * as harness from '../dist/harness.js';

// The harness's bounds, by value too: a tree without them runs the same steps (and its quiet turn never ends).
const CODEX_IDLE_MS = harness.CODEX_IDLE_MS ?? 10 * 60_000;
const CODEX_IDLE_GRACE_MS = harness.CODEX_IDLE_GRACE_MS ?? 30_000;

process.env.AGENTRUN_CODEX_STANDIN = '1';
const FAKE = fileURLToPath(new URL('./fake-app-server.mjs', import.meta.url));
const test = (name, fn) => nodeTest(name, { timeout: 30_000 }, fn);
const ROOT = mkdtempSync(join(tmpdir(), 'agentrun-codex-idle-'));
after(() => rmSync(ROOT, { recursive: true, force: true }));
const MODELS = { beforeRequest: async () => {}, afterRequest: async () => {} };

/** A clock the test moves: it stands still between `advance`s, and a timer fires only when one takes the clock to its time. */
function manualClock() {
  let now = Date.now();
  const timers = new Set();
  const clock = {
    now: () => now,
    setTimeout(fire, ms) {
      const timer = { fire, at: now + ms };
      timers.add(timer);
      return timer;
    },
    clearTimeout: (timer) => void timers.delete(timer),
    /** How many timers are set: the turn's bound is armed once there is one. */
    pending: () => timers.size,
    advance(ms) {
      now += ms;
      for (const timer of [...timers]) if (timer.at <= now && timers.delete(timer)) timer.fire();
    },
  };
  return clock;
}

/** A session on the stand-in whose turns do `script`'s steps in order, timed on `clock`. */
async function session(t, script, tools, clock, env = {}) {
  const dir = mkdtempSync(join(ROOT, 's-'));
  const file = join(dir, 'script.json');
  writeFileSync(file, JSON.stringify(script));
  const logs = [];
  const codex = codexAdapter({
    model: 'luna-test',
    provider: { origin: 'https://provider.invalid', credential: () => 'provider-secret' },
    sessionsDir: join(dir, 'sessions'),
    standIn: { command: process.execPath, args: [FAKE], env: { FAKE_CODEX_SCRIPT: file, ...env } },
    log: (message, fields) => logs.push(`${message} ${JSON.stringify(fields ?? {})}`),
    idleClock: clock,
  });
  const spec = { key: 's1', label: 'root', system: [], tools, context: 'fresh' };
  const store = memorySessionStore();
  const s = await codex.open(spec, { writer: await store.open(spec.key), models: MODELS, signal: new AbortController().signal, onEvent: () => {} });
  t.after(() => s.close());
  return { s, logs };
}

/** A tool that tells when it is called, and answers when `release()` is called (at once, unless `held`). */
function tool(name, held = false) {
  let called;
  const calledNow = new Promise((resolve) => (called = resolve));
  let release;
  const released = new Promise((resolve) => (release = resolve));
  if (!held) release();
  const spec = { name, description: `The ${name} tool.`, inputSchema: { type: 'object', properties: {} }, replay: 'safe', call: async () => (called(), await released, { text: `${name} done` }) };
  return { spec, calledNow, release };
}

/** Lets the drive read what the stand-in sent (its notifications and lines) before the clock moves. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 300));

/** Waits for the turn's bound to be armed (a sent message's turn starts after `send` returns), then lets the drive read. */
async function armed(clock) {
  for (let i = 0; clock.pending() === 0; i++) {
    assert.ok(i < 500, 'the turn armed its bound');
    await delay(10);
  }
  await settle();
}

/** The turn's end, or `open` if it has not ended within `ms` of real time. */
const endWithin = (s, ms = 5_000) => Promise.race([s.turnEnd(), delay(ms).then(() => 'open')]);

test('Codex that holds a tool result and goes quiet with nothing out fails the turn, saying so and naming what it did last', async (t) => {
  const clock = manualClock();
  const lookup = tool('lookup');
  const { s, logs } = await session(t, ['idle after lookup'], [lookup.spec], clock);
  await s.send('Look it up, then go on.');
  await lookup.calledNow;
  await settle();
  clock.advance(CODEX_IDLE_MS - 1_000);
  await settle();
  assert.ok(!logs.some((line) => /went quiet/.test(line)), `inside the bound nothing happens: ${logs.join('\n')}`);
  clock.advance(1_000);
  const end = await s.turnEnd();
  assert.equal(end.status, 'failed', JSON.stringify(end));
  assert.match(end.error, /^Codex stopped working: it went 10 min with no model request, tool call or command out/);
  assert.match(end.error, /The turn was stopped; run it again\.$/);
  const quiet = logs.find((line) => /codex: Codex went quiet in an open turn with nothing out: the turn fails/.test(line));
  assert.ok(quiet, logs.join('\n'));
  assert.match(quiet, /item\/tool\/call answered@/, 'the line names what Codex did last, by method and time');
  assert.ok(!logs.some((line) => /did not end the quiet turn/.test(line)), 'Codex ended the turn on the interrupt');
});

test('Codex that does not end the quiet turn on its interrupt has it ended by the harness after the grace', async (t) => {
  const clock = manualClock();
  const { s, logs } = await session(t, ['idle deaf'], [], clock);
  await s.send('Go.');
  await armed(clock);
  clock.advance(CODEX_IDLE_MS);
  await settle();
  clock.advance(CODEX_IDLE_GRACE_MS);
  const end = await s.turnEnd();
  assert.equal(end.status, 'failed', JSON.stringify(end));
  assert.match(end.error, /^Codex stopped working/);
  assert.ok(logs.some((line) => /codex: Codex did not end the quiet turn on its interrupt: the harness ends it/.test(line)), logs.join('\n'));
});

test('a turn whose start Codex never answers fails at the bound too: the harness ends it after the grace', async (t) => {
  const clock = manualClock();
  const { s, logs } = await session(t, ['say never'], [], clock, { FAKE_CODEX_DEAF_START: '1' });
  await s.send('Go.');
  await armed(clock);
  clock.advance(CODEX_IDLE_MS);
  await settle();
  clock.advance(CODEX_IDLE_GRACE_MS);
  const end = await s.turnEnd();
  assert.equal(end.status, 'failed', JSON.stringify(end));
  assert.match(end.error, /^Codex stopped working: it went 10 min with no model request/);
  assert.match(end.error, /its last: turn\/start at /, 'what it did last: it was asked to start the turn');
  assert.ok(logs.some((line) => /codex: Codex did not end the quiet turn on its interrupt: the harness ends it/.test(line)), logs.join('\n'));
});

test('Codex that dropped a tool\'s answer fails the turn at the bound: the call\'s item it never completes is not work out', async (t) => {
  const clock = manualClock();
  const lookup = tool('lookup');
  const { s, logs } = await session(t, ['idle dropped lookup'], [lookup.spec], clock);
  await s.send('Look it up, then go on.');
  await lookup.calledNow;
  await settle();
  clock.advance(CODEX_IDLE_MS - 1);
  await settle();
  assert.ok(!logs.some((line) => /went quiet/.test(line)), `inside the bound nothing happens: ${logs.join('\n')}`);
  clock.advance(1);
  const end = await endWithin(s);
  assert.notEqual(end, 'open', `the turn ended at the bound: ${logs.join('\n')}`);
  assert.equal(end.status, 'failed', JSON.stringify(end));
  assert.match(end.error, /^Codex stopped working: it went 10 min with no model request, tool call or command out/);
  assert.match(end.error, /\(its last: item\/tool\/call answered at /, 'what it did last: it was answered');
});

test('the bound runs from the last thing Codex said: a tool answered mid-bound moves it, and it fires then, not a bound later', async (t) => {
  const clock = manualClock();
  const lookup = tool('lookup', true);
  const { s, logs } = await session(t, ['idle after lookup'], [lookup.spec], clock);
  await s.send('Look it up, then go on.');
  await lookup.calledNow;
  await settle();
  clock.advance(CODEX_IDLE_MS / 2);
  lookup.release();
  await settle();
  // The bound the turn armed at its start comes: the tool's answer was half a bound ago.
  clock.advance(CODEX_IDLE_MS / 2);
  await settle();
  clock.advance(CODEX_IDLE_MS / 2 - 1);
  await settle();
  assert.ok(!logs.some((line) => /went quiet/.test(line)), `a bound after the answer, less 1 ms: nothing yet: ${logs.join('\n')}`);
  clock.advance(1);
  const end = await endWithin(s);
  assert.notEqual(end, 'open', `the turn ended a bound after the answer: ${logs.join('\n')}`);
  assert.equal(end.status, 'failed', JSON.stringify(end));
  assert.match(end.error, /^Codex stopped working: it went 10 min /);
});

test('control: a tool call that runs past the bound is work out, not silence, and its turn completes', async (t) => {
  const clock = manualClock();
  const slow = tool('slow', true);
  const { s, logs } = await session(t, ['call slow {}'], [slow.spec], clock);
  await s.send('Run the slow one.');
  await slow.calledNow;
  await settle();
  clock.advance(CODEX_IDLE_MS * 3);
  await settle();
  slow.release();
  const end = await s.turnEnd();
  assert.equal(end.status, 'completed', JSON.stringify({ end, logs }));
  assert.ok(!logs.some((line) => /went quiet/.test(line)), logs.join('\n'));
});

test('control: a command open past the bound with no output is work out, and its turn completes', async (t) => {
  const clock = manualClock();
  const release = join(mkdtempSync(join(ROOT, 'r-')), 'release');
  const { s, logs } = await session(t, ['busy item'], [], clock, { FAKE_CODEX_RELEASE: release });
  await s.send('Run it.');
  await armed(clock);
  clock.advance(CODEX_IDLE_MS * 3);
  await settle();
  writeFileSync(release, '');
  const end = await endWithin(s);
  assert.equal(end.status, 'completed', JSON.stringify({ end, logs }));
  assert.ok(!logs.some((line) => /went quiet/.test(line)), logs.join('\n'));
});

nodeTest('control: Codex writing its rollout and saying nothing is not quiet, and its turn completes', { timeout: 60_000 }, async (t) => {
  const clock = manualClock();
  const release = join(mkdtempSync(join(ROOT, 'r-')), 'release');
  const { s, logs } = await session(t, ['busy lines'], [], clock, { FAKE_CODEX_RELEASE: release });
  await s.send('Work.');
  await armed(clock);
  // The harness reads the rollout every 2 s: each step lets it read, then moves the clock 0.4 of a bound (2.4 bounds in all).
  for (let i = 0; i < 6; i++) {
    await delay(2_500);
    clock.advance(CODEX_IDLE_MS * 0.4);
  }
  await settle();
  assert.ok(!logs.some((line) => /went quiet/.test(line)), logs.join('\n'));
  writeFileSync(release, '');
  const end = await endWithin(s);
  assert.equal(end.status, 'completed', JSON.stringify({ end, logs }));
});

test('control: a turn that ends inside the bound is never stopped, and the bound does not outlive it', async (t) => {
  const clock = manualClock();
  const { s, logs } = await session(t, ['all done', 'all done again'], [], clock);
  await s.send('Hi.');
  assert.equal((await s.turnEnd()).status, 'completed');
  clock.advance(CODEX_IDLE_MS * 2);
  await settle();
  await s.send('Again.');
  assert.equal((await s.turnEnd()).status, 'completed');
  assert.ok(!logs.some((line) => /went quiet/.test(line)), logs.join('\n'));
});
