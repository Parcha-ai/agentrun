// Codex that goes quiet in an open turn with nothing out fails the turn, saying so, instead of holding it open until the
// caller gives up on the run. Nothing out: no model request at the proxy, no tool call (a request of Codex's to the harness)
// or command running, no script with the code-mode host. Quiet: no notification, no request and no rollout line for
// CODEX_IDLE_MS. The turn is interrupted; a Codex that does not end it on the interrupt has it ended by the harness after
// CODEX_IDLE_GRACE_MS. A tool's answer Codex dropped leaves the call's item open, and that is not work out. A command's
// item is work out only while it is open: once completed, or left open by a turn that ended, it holds nothing. The controls: a
// tool call that runs past the bound, a command open past it, Codex writing its rollout and saying nothing, and a turn that
// ends inside the bound, are left alone.
// On the stand-in app-server (fake-app-server.mjs): no key, no network, no Codex. Time is the adapter's idle clock, which the
// test moves, and only once the adapter has read what the stand-in sent and wrote before (`heardAll`, `linesRead`): read
// later, it would count from the later time. A timer of that clock runs inside `advance`, and what the bound does then (its
// log line, or its timer set again) is done when `advance` returns: a row that shows nothing happened looks right after it.
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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
    /** Moves the clock, and runs the timers that came due. Returns how many ran. */
    advance(ms) {
      now += ms;
      let ran = 0;
      for (const timer of [...timers]) {
        if (timer.at > now || !timers.delete(timer)) continue;
        ran++;
        timer.fire();
      }
      return ran;
    },
  };
  return clock;
}

/** A session on the stand-in whose turns do `script`'s steps in order, timed on `clock`. `steer`: a person's steer, placed
 *  in the log beside the first prompt's placement, as the host places one. */
async function session(t, script, tools, clock, env = {}, steer) {
  const dir = mkdtempSync(join(ROOT, 's-'));
  const file = join(dir, 'script.json');
  writeFileSync(file, JSON.stringify(script));
  const logs = [];
  const codex = codexAdapter({
    model: 'luna-test',
    provider: { origin: 'https://provider.invalid', credential: () => 'provider-secret' },
    sessionsDir: join(dir, 'sessions'),
    standIn: { command: process.execPath, args: [FAKE], env: { FAKE_CODEX_SCRIPT: file, FAKE_CODEX_SAYS_QUIET: '1', ...env } },
    log: (message, fields) => logs.push(`${message} ${JSON.stringify(fields ?? {})}`),
    idleClock: clock,
  });
  const spec = { key: 's1', label: 'root', system: [], tools, context: 'fresh' };
  const store = memorySessionStore();
  const inner = await store.open(spec.key);
  let steered = false;
  const writer = !steer ? inner : { key: inner.key, sync: () => inner.sync(), read: () => inner.read(), append: (records) => {
    if (!steered && records.some((r) => r.kind === 'kernel.start' && Array.isArray(r.data?.placed) && r.data.placed.length)) {
      steered = true;
      records.push({ kind: 'kernel.submission', data: { id: 'steer-1', kind: 'steer', text: steer, receivedAt: new Date().toISOString() } });
    }
    return inner.append(records);
  } };
  const s = await codex.open(spec, { writer, models: MODELS, signal: new AbortController().signal, onEvent: () => {} });
  t.after(() => s.close());
  return { s, logs, store, sessions: join(dir, 'sessions') };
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

/** Waits until `ready()` holds, looking every 10 ms. One that never does fails with `missing()`: what did not come. */
async function until(ready, missing, ms = 10_000) {
  for (const end = Date.now() + ms; !(await ready()); await delay(10)) {
    if (Date.now() >= end) assert.fail(`not within ${ms / 1000} s: ${missing()}`);
  }
}

/** `promise`'s value, or `late` if it has none within `ms` of real time. */
async function within(promise, ms, late) {
  const timer = new AbortController();
  try {
    return await Promise.race([promise, delay(ms, late, { signal: timer.signal })]);
  } finally {
    timer.abort();
  }
}

/** Waits for the tool's call. The adapter has heard the request for it, and what the stand-in sent before that. */
async function called(tool) {
  if ((await within(tool.calledNow, 10_000, 'not called')) === 'not called') assert.fail(`not within 10 s: the call of ${tool.spec.name}`);
}

/** Waits for the turn's bound to be armed (a sent message's turn starts after `send` returns). */
const armed = (clock) => until(() => clock.pending() > 0, () => 'the bound of the turn, set on the clock');

/** The lines the stand-in has written to its rollout. */
const written = ({ sessions }) =>
  !existsSync(sessions) ? [] : readdirSync(sessions, { recursive: true }).filter((name) => /rollout-.*\.jsonl$/.test(name))
    .flatMap((name) => readFileSync(join(sessions, name), 'utf8').split('\n').slice(0, -1));

/** The rollout lines in the session's log. The adapter puts a line there as it reads it, and counts from then. */
const read = async ({ store }) =>
  (await store.read('s1')).filter((r) => r.kind === 'kernel.start' && r.data?.name === 'journal')
    .flatMap((r) => Object.entries(r.data.input?.streams ?? {}))
    .flatMap(([name, stream]) => (name.startsWith('rollout:') ? stream.entries.map((entry) => entry.data) : []));

/** Waits until the adapter has read every line the stand-in has written by now. */
async function linesRead(session) {
  const lines = written(session);
  let left = lines;
  await until(async () => {
    const got = new Set(await read(session));
    left = lines.filter((line) => !got.has(line));
    return left.length === 0;
  }, () => `the adapter's read of the rollout: ${left.length} of its ${lines.length} lines missing, the first ${left[0]?.slice(0, 200)}`);
}

/** Waits until the adapter has read all the stand-in sends and writes before it waits, in the `nth` step that waits. */
async function heardAll(session, nth = 1) {
  const count = () => session.logs.filter((line) => line.startsWith('codex: stdout noise') && line.includes('stand-in: all said')).length;
  await until(() => count() >= nth, () => `the adapter's read of the stand-in's "all said" line ${nth} (${count()} read): ${session.logs.join('\n')}`);
  await linesRead(session);
}

/** Waits until the stand-in has received `method` (its FAKE_CODEX_LOG file, `methods`). */
const received = (methods, method) =>
  until(() => existsSync(methods) && readFileSync(methods, 'utf8').split('\n').includes(method), () => `${method} at the stand-in`);

const wentQuiet = (logs) => logs.some((line) => /went quiet/.test(line));

/** The turn's end, or `open` if it has not ended within `ms` of real time. */
const endWithin = (s, ms = 10_000) => within(s.turnEnd(), ms, 'open');

/** The turn's end, which must come. */
async function ended(s, logs) {
  const end = await endWithin(s);
  assert.notEqual(end, 'open', `not within 10 s: the turn's end: ${logs.join('\n')}`);
  return end;
}

test('Codex that holds a tool result and goes quiet with nothing out fails the turn, saying so and naming what it did last', async (t) => {
  const clock = manualClock();
  const lookup = tool('lookup');
  const run = await session(t, ['idle after lookup'], [lookup.spec], clock);
  const { s, logs } = run;
  await s.send('Look it up, then go on.');
  await called(lookup);
  await heardAll(run);
  clock.advance(CODEX_IDLE_MS - 1_000);
  assert.ok(!wentQuiet(logs), `inside the bound nothing happens: ${logs.join('\n')}`);
  clock.advance(1_000);
  const end = await ended(s, logs);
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
  const methods = join(mkdtempSync(join(ROOT, 'm-')), 'methods');
  const run = await session(t, ['idle deaf'], [], clock, { FAKE_CODEX_LOG: methods });
  const { s, logs } = run;
  await s.send('Go.');
  await heardAll(run);
  clock.advance(CODEX_IDLE_MS);
  assert.ok(wentQuiet(logs), `the bound came: ${logs.join('\n')}`);
  await received(methods, 'turn/interrupt');
  clock.advance(CODEX_IDLE_GRACE_MS);
  const end = await ended(s, logs);
  assert.equal(end.status, 'failed', JSON.stringify(end));
  assert.match(end.error, /^Codex stopped working/);
  assert.ok(logs.some((line) => /codex: Codex did not end the quiet turn on its interrupt: the harness ends it/.test(line)), logs.join('\n'));
});

test('a turn whose start Codex never answers fails at the bound too: the harness ends it after the grace', async (t) => {
  const clock = manualClock();
  const methods = join(mkdtempSync(join(ROOT, 'm-')), 'methods');
  const { s, logs } = await session(t, ['say never'], [], clock, { FAKE_CODEX_DEAF_START: '1', FAKE_CODEX_LOG: methods });
  await s.send('Go.');
  await armed(clock);
  // It says nothing and writes nothing: there is only its start to wait for.
  await received(methods, 'turn/start');
  clock.advance(CODEX_IDLE_MS);
  assert.ok(wentQuiet(logs), `the bound came: ${logs.join('\n')}`);
  clock.advance(CODEX_IDLE_GRACE_MS);
  const end = await ended(s, logs);
  assert.equal(end.status, 'failed', JSON.stringify(end));
  assert.match(end.error, /^Codex stopped working: it went 10 min with no model request/);
  assert.match(end.error, /its last: turn\/start at /, 'what it did last: it was asked to start the turn');
  assert.ok(logs.some((line) => /codex: Codex did not end the quiet turn on its interrupt: the harness ends it/.test(line)), logs.join('\n'));
});

test('Codex that dropped a tool\'s answer fails the turn at the bound: the call\'s item it never completes is not work out', async (t) => {
  const clock = manualClock();
  const lookup = tool('lookup');
  const run = await session(t, ['idle dropped lookup'], [lookup.spec], clock);
  const { s, logs } = run;
  await s.send('Look it up, then go on.');
  await called(lookup);
  await heardAll(run);
  clock.advance(CODEX_IDLE_MS - 1);
  assert.ok(!wentQuiet(logs), `inside the bound nothing happens: ${logs.join('\n')}`);
  clock.advance(1);
  const end = await endWithin(s);
  assert.notEqual(end, 'open', `the turn ended at the bound: ${logs.join('\n')}`);
  assert.equal(end.status, 'failed', JSON.stringify(end));
  assert.match(end.error, /^Codex stopped working: it went 10 min with no model request, tool call or command out/);
  assert.match(end.error, /\(its last: item\/tool\/call answered at /, 'what it did last: it was answered');
});

test('a command that completed is no longer work out: Codex quiet after it fails the turn at the bound', async (t) => {
  const clock = manualClock();
  const lookup = tool('lookup');
  const run = await session(t, ['idle ran dropped lookup'], [lookup.spec], clock);
  const { s, logs } = run;
  await s.send('Run it, look it up, then go on.');
  // The command's item started and completed before the tool was called: the harness has read both.
  await called(lookup);
  await heardAll(run);
  clock.advance(CODEX_IDLE_MS - 1);
  assert.ok(!wentQuiet(logs), `inside the bound nothing happens: ${logs.join('\n')}`);
  clock.advance(1);
  const end = await endWithin(s);
  assert.notEqual(end, 'open', `the completed command held nothing, and the turn ended at the bound: ${logs.join('\n')}`);
  assert.equal(end.status, 'failed', JSON.stringify(end));
  assert.match(end.error, /^Codex stopped working: it went 10 min with no model request, tool call or command out/);
});

// A steer Codex refuses (its turn ended first) runs as one more Codex turn of the same app-server: the item the first left
// open must not carry into it.
nodeTest('a command item an earlier Codex turn left open holds nothing in the next: Codex quiet there fails it at the bound', { timeout: 60_000 }, async (t) => {
  const clock = manualClock();
  const lookup = tool('lookup');
  const dir = mkdtempSync(join(ROOT, 'r-'));
  const release = join(dir, 'release');
  const methods = join(dir, 'methods');
  const run = await session(t, ['left open', 'idle dropped lookup'], [lookup.spec], clock, { FAKE_CODEX_RELEASE: release, FAKE_CODEX_LOG: methods, FAKE_CODEX_STEER: 'reject' }, 'and look it up');
  const { s, logs } = run;
  await s.send('Start it.');
  // The harness sends the steer on its inbox poll while the first turn runs, and Codex refuses it: it is carried.
  await received(methods, 'turn/steer');
  await heardAll(run);
  writeFileSync(release, '');
  await called(lookup);
  await heardAll(run, 2);
  clock.advance(CODEX_IDLE_MS - 1);
  assert.ok(!wentQuiet(logs), `inside the bound nothing happens: ${logs.join('\n')}`);
  clock.advance(1);
  const end = await endWithin(s);
  assert.notEqual(end, 'open', `the first turn's item did not carry over, and the turn ended at the bound: ${logs.join('\n')}`);
  assert.equal(end.status, 'failed', JSON.stringify(end));
  assert.match(end.error, /^Codex stopped working: it went 10 min with no model request, tool call or command out/);
  assert.equal(readFileSync(methods, 'utf8').split('\n').filter((m) => m === 'initialize').length, 1, 'setup: both Codex turns ran on one app-server');
});

test('the bound runs from the last thing Codex said: a tool answered mid-bound moves it, and it fires then, not a bound later', async (t) => {
  const clock = manualClock();
  const lookup = tool('lookup', true);
  const run = await session(t, ['idle after lookup'], [lookup.spec], clock);
  const { s, logs } = run;
  await s.send('Look it up, then go on.');
  await called(lookup);
  await linesRead(run);
  clock.advance(CODEX_IDLE_MS / 2);
  lookup.release();
  await heardAll(run);
  // The bound the turn armed at its start comes: the tool's answer was half a bound ago.
  assert.equal(clock.advance(CODEX_IDLE_MS / 2), 1, 'the bound came');
  assert.equal(clock.pending(), 1, `it was set again: ${logs.join('\n')}`);
  clock.advance(CODEX_IDLE_MS / 2 - 1);
  assert.ok(!wentQuiet(logs), `a bound after the answer, less 1 ms: nothing yet: ${logs.join('\n')}`);
  clock.advance(1);
  const end = await endWithin(s);
  assert.notEqual(end, 'open', `the turn ended a bound after the answer: ${logs.join('\n')}`);
  assert.equal(end.status, 'failed', JSON.stringify(end));
  assert.match(end.error, /^Codex stopped working: it went 10 min /);
});

test('control: a tool call that runs past the bound is work out, not silence, and its turn completes', async (t) => {
  const clock = manualClock();
  const slow = tool('slow', true);
  const run = await session(t, ['call slow {}'], [slow.spec], clock);
  const { s, logs } = run;
  await s.send('Run the slow one.');
  await called(slow);
  await linesRead(run);
  assert.equal(clock.advance(CODEX_IDLE_MS * 3), 1, 'the bound came');
  assert.equal(clock.pending(), 1, `it was set again: ${logs.join('\n')}`);
  slow.release();
  const end = await ended(s, logs);
  assert.equal(end.status, 'completed', JSON.stringify({ end, logs }));
  assert.ok(!wentQuiet(logs), logs.join('\n'));
});

test('control: a command open past the bound with no output is work out, and its turn completes', async (t) => {
  const clock = manualClock();
  const release = join(mkdtempSync(join(ROOT, 'r-')), 'release');
  const run = await session(t, ['busy item'], [], clock, { FAKE_CODEX_RELEASE: release });
  const { s, logs } = run;
  await s.send('Run it.');
  await heardAll(run);
  assert.equal(clock.advance(CODEX_IDLE_MS * 3), 1, 'the bound came');
  assert.equal(clock.pending(), 1, `it was set again: ${logs.join('\n')}`);
  writeFileSync(release, '');
  const end = await endWithin(s);
  assert.equal(end.status, 'completed', JSON.stringify({ end, logs }));
  assert.ok(!wentQuiet(logs), logs.join('\n'));
});

nodeTest('control: Codex writing its rollout and saying nothing is not quiet, and its turn completes', { timeout: 60_000 }, async (t) => {
  const clock = manualClock();
  const release = join(mkdtempSync(join(ROOT, 'r-')), 'release');
  const run = await session(t, ['busy lines'], [], clock, { FAKE_CODEX_RELEASE: release });
  const { s, logs } = run;
  await s.send('Work.');
  await heardAll(run);
  // Each step moves the clock 0.4 of a bound (2.4 bounds in all), then waits until the adapter has read a line written since.
  let came = 0;
  for (let i = 0; i < 6; i++) {
    came += clock.advance(CODEX_IDLE_MS * 0.4);
    const before = written(run).length;
    await until(async () => (await read(run)).length > before, () => `the adapter's read of a rollout line written after move ${i + 1} of the clock`);
  }
  assert.ok(came > 0, 'the bound came');
  assert.ok(!wentQuiet(logs), logs.join('\n'));
  writeFileSync(release, '');
  const end = await endWithin(s);
  assert.equal(end.status, 'completed', JSON.stringify({ end, logs }));
});

test('control: a turn that ends inside the bound is never stopped, and the bound does not outlive it', async (t) => {
  const clock = manualClock();
  const { s, logs } = await session(t, ['all done', 'all done again'], [], clock);
  await s.send('Hi.');
  assert.equal((await ended(s, logs)).status, 'completed');
  await until(() => clock.pending() === 0, () => 'the bound of the ended turn, taken off the clock');
  assert.equal(clock.advance(CODEX_IDLE_MS * 2), 0, 'no bound came after the turn');
  await s.send('Again.');
  assert.equal((await ended(s, logs)).status, 'completed');
  assert.ok(!wentQuiet(logs), logs.join('\n'));
});
