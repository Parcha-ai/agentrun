// A code-mode host that goes silent ends its script, not the run. The pinned binary and its real host through the adapter,
// with a scripted Responses provider behind the session's proxy; the host is silent through a stand-in in its place or
// before it (code-mode-stand-in-host.mjs) on its first start, and is the real one from its next. The harness's bound on a
// silent host is timed on a clock the test moves (`clock`), so no row waits it out; one row waits out Codex's own, which no
// clock of the adapter's moves. The rows on the stand-in app-server (fake-app-server.mjs) give Codex's answer as it words it.
//
// The harness starts app-server anew (`Restart`, within APP_SERVER_RESTARTS), resumes the thread and tells the model the
// script did not finish and which of its calls are on record; none is made again. Once in a turn: a second silence fails it.
//
// A drive has a deadline only where its host names one. The adapter names none, so the rows past ten minutes move both
// clocks there (`late`); the rows of a host that names one drive the harness itself (`hosted`), over the stand-in.
//
// Without the binary these skip; with AGENTRUN_CODEX_REQUIRE_BINARY=1 (CI) a missing or different binary fails. The rows
// on the stand-in app-server need none.
import assert from 'node:assert/strict';
import { chmodSync, copyFileSync, existsSync, linkSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { env } from 'node:process';
import { getEventListeners } from 'node:events';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { openDrive } from '@parcha/agentrun-kernel/kernel';
import { memorySessionStore } from '@parcha/agentrun-kernel/testing';
import { HOST_CALL_STOP_MS } from '@parcha/agentrun-kernel';
import { HOST_SILENCE_MS } from '../dist/code-mode.js';
import { codexHarness } from '../dist/harness.js';
import { localMachine } from '../dist/host/machine.js';
import { binary, CODE, skip, words, world } from './children-world.mjs';

env.AGENTRUN_CODEX_STANDIN = '1';
const STAND_IN_HOST = fileURLToPath(new URL('./code-mode-stand-in-host.mjs', import.meta.url));
const FAKE = fileURLToPath(new URL('./fake-app-server.mjs', import.meta.url));

const YIELD_MS = 1_000;
const script = (body) => `// @exec: {"yield_time_ms": ${YIELD_MS}}\n${body}`;
const exec = (callId, input) => ({ type: 'custom_tool_call', name: 'exec', call_id: callId, input });
const LOOKUP = script('text(await tools.lookup({ q: "x" }));');
const TOLD = /did not finish: its runtime stopped answering and was started anew/;
const FAILED = new RegExp(`^codex-code-mode-host did not run the model's script: the host left it unanswered for ${Math.round((YIELD_MS + HOST_SILENCE_MS) / 1000)} s$`);

/** `what` holds within `ms`, timed apart from `Date.now`, which `late` moves. */
const until = async (what, ms = 20_000) => {
  for (const end = performance.now() + ms; !(await what()); await new Promise((r) => setTimeout(r, 25))) if (performance.now() > end) assert.fail(`not within ${ms} ms: ${what}`);
};

/** A clock the test moves: it stands still between `advance`s. `armed()` resolves once a timer waits on it. */
function manualClock() {
  let now = Date.now();
  const timers = new Set();
  let waiting = Promise.withResolvers();
  return {
    now: () => now,
    setTimeout(fire, ms) {
      const timer = { fire, at: now + ms };
      timers.add(timer);
      waiting.resolve();
      return timer;
    },
    clearTimeout(timer) {
      timers.delete(timer);
      if (!timers.size) waiting = Promise.withResolvers();
    },
    armed: () => waiting.promise,
    /** How long each timer that waits on the clock has still to go. */
    delays: () => [...timers].map((timer) => timer.at - now),
    advance(ms) {
      now += ms;
      for (const timer of [...timers]) {
        if (timer.at > now || !timers.delete(timer)) continue;
        if (!timers.size) waiting = Promise.withResolvers();
        timer.fire();
      }
    },
  };
}

/** The pinned `codex` with its real host beside it, for the adapter's check of both; `swap()` then puts the host in: it is
 *  `mode`'s stand-in on its first start (every start, `always`), the real host from the next. `quiet` is the file the
 *  stand-in writes once it has gone silent. */
function hostDir(t, mode, { always = false } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'agentrun-codex-silent-host-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const place = (from, to) => { try { linkSync(from, to); } catch { copyFileSync(from, to); } };
  const real = join(dirname(binary.path), 'codex-code-mode-host');
  place(binary.path, join(dir, 'codex'));
  const host = join(dir, 'codex-code-mode-host');
  place(real, host);
  const quiet = join(dir, 'quiet');
  const swap = () => {
    rmSync(host);
    const stand = `STAND_IN_QUIET="${quiet}" exec "${process.execPath}" "${STAND_IN_HOST}" ${mode} "${real}" "$@"`;
    writeFileSync(host, `#!/bin/sh\n${always ? stand : `if [ ! -e "${dir}/started" ]; then : > "${dir}/started"; ${stand}; fi\nexec "${real}" "$@"`}\n`);
    chmodSync(host, 0o755);
  };
  return { options: { binary: { path: join(dir, 'codex') }, codeModeHostJail: { mode: 'off' } }, quiet, swap };
}

/** A session whose model answers its request `k` with `answers[k]` (or `answers(k, body)`), then "done", over a host silent as `mode` says. */
async function session(t, mode, answers, { always, call, admit, writer, app, signal } = {}) {
  const clock = manualClock();
  const logs = [];
  /** The word of each silent host that failed its turn: why app-server was not started anew. */
  const refused = [];
  const log = (message, fields) => {
    logs.push(message);
    if (fields?.refused) refused.push(fields.refused);
  };
  const host = mode ? hostDir(t, mode, { always }) : undefined;
  const w = world(t, CODE, async (_who, k, body) => (typeof answers === 'function' ? answers(k, JSON.stringify(body.input), clock) : answers[k]) ?? [words('done')], { subagents: false, call, admit, more: { ...(host?.options ?? {}), ...(app ?? {}), clock, log } });
  host?.swap();
  if (writer) w.writer = writer(logs);
  const s = await w.open_(signal);
  await s.send('go');
  const ending = s.turnEnd();
  let over = false;
  void ending.then(() => (over = true), () => (over = true));
  /** The host goes silent, and the adapter's clock passes what it allows. */
  const silence = async (yieldMs = YIELD_MS) => {
    await until(() => over || existsSync(host.quiet), 60_000);
    assert.ok(existsSync(host.quiet), 'setup: the stand-in went silent before the turn ended');
    rmSync(host.quiet);
    await clock.armed();
    clock.advance(yieldMs + HOST_SILENCE_MS);
  };
  const end = async () => {
    const got = await ending;
    await s.close();
    return got;
  };
  return { w, s, logs, refused, clock, silence, end, ending, over: () => over };
}

/** Past the ten minutes a drive whose host names no deadline once gave itself. */
const PAST_MS = 11 * 60_000;
/** The drive has run that long: the wall clock and the adapter's both moved on. */
function late(t, clock) {
  const real = Date.now.bind(Date);
  t.mock.method(Date, 'now', () => real() + PAST_MS);
  clock.advance(PAST_MS);
}

/** What request `k` of the model held, as text. */
const request = (w, k) => JSON.stringify(w.bodies[k]?.body.input ?? null);
/** The output request `k` held for the call `callId`. */
const output = (w, k, callId) => JSON.stringify(w.bodies[k]?.body.input.find((item) => item.call_id === callId && /_output$/.test(item.type))?.output);
/** Each request was asked once and booked once. */
const bookedOnce = (w, requests) => {
  assert.equal(w.bodies.length, requests, 'the requests the provider had');
  assert.equal(w.asked.length, requests, 'each asked once');
  assert.equal(w.booked.length, requests, 'each booked once');
};

test('a host that goes silent once: the turn goes on, the model is told, its next request is sent, and the run ends well', { skip, timeout: 120_000 }, async (t) => {
  const run = await session(t, 'started-hang', [[exec('call_silent', LOOKUP)], [exec('call_again', LOOKUP)]]);
  await run.silence();
  const end = await run.end();
  assert.equal(end.status, 'completed', JSON.stringify(end));
  assert.match(output(run.w, 1, 'call_silent'), TOLD);
  assert.match(output(run.w, 1, 'call_silent'), /No tool call of it is on record/);
  assert.match(output(run.w, 2, 'call_again'), /found/);
  assert.deepEqual(run.w.ran, ['x']);
  bookedOnce(run.w, 3);
});

test('a host silent twice in one turn fails the turn, in the words it had', { skip, timeout: 120_000 }, async (t) => {
  const run = await session(t, 'started-hang', [[exec('call_silent', LOOKUP)], [exec('call_again', LOOKUP)]], { always: true });
  await run.silence();
  await run.silence();
  const end = await run.end();
  assert.equal(end.status, 'failed', JSON.stringify(end));
  assert.match(end.error, FAILED);
  assert.deepEqual(run.w.ran, []);
});

test('a nested call that ran before the silence is not run again, and the model is told of it', { skip, timeout: 120_000 }, async (t) => {
  const two = script('text(await tools.lookup({ q: "first" }));\ntext(await tools.lookup({ q: "second" }));');
  const run = await session(t, 'quiet-after-call', [[exec('call_silent', two)]]);
  await run.silence();
  const end = await run.end();
  assert.equal(end.status, 'completed', JSON.stringify(end));
  assert.deepEqual(run.w.ran, ['first'], 'it ran once, and nothing after it');
  assert.match(output(run.w, 1, 'call_silent'), TOLD);
  assert.match(output(run.w, 1, 'call_silent'), /1\. lookup completed: \\+"found/, 'with what it answered');
  assert.doesNotMatch(output(run.w, 1, 'call_silent'), /2\. lookup/);
  bookedOnce(run.w, 2);
});

test('a host silent on a wait: the script it waited on did not finish, and the turn goes on', { skip, timeout: 120_000 }, async (t) => {
  const run = await session(t, 'quiet-on-wait', [
    [exec('call_open', script('await new Promise((r) => setTimeout(r, 600_000));'))],
    [{ type: 'function_call', name: 'wait', call_id: 'call_wait', arguments: JSON.stringify({ cell_id: '1', yield_time_ms: YIELD_MS }) }],
  ]);
  await run.silence();
  const end = await run.end();
  assert.equal(end.status, 'completed', JSON.stringify(end));
  assert.match(output(run.w, 2, 'call_wait'), TOLD);
  assert.match(output(run.w, 2, 'call_wait'), /in cell 1/);
  bookedOnce(run.w, 3);
});

test('a host Codex gives up on while a call of the script still runs: the call ends once, its outcome is told, and it is not made again', { skip, timeout: 300_000 }, async (t) => {
  // The script yields with its call out, and the host never answers the wait on it: the adapter does not time a host while a
  // call runs, so Codex says so itself, on its own clock. The call is out until a moment after the harness has heard it.
  let returned = false;
  let run;
  const call = async () => {
    await until(() => run.logs.some((line) => /code-mode host went silent/.test(line)), 200_000);
    await new Promise((r) => setTimeout(r, 1_000));
    returned = true;
    return 'charged';
  };
  const toldAfter = [];
  const answers = (k, input) => {
    if (TOLD.test(input)) return void toldAfter.push(returned);
    if (k === 0) return [exec('call_open', script('text(await tools.lookup({ q: "slow" }));'))];
    if (k === 1) return [{ type: 'function_call', name: 'wait', call_id: 'call_wait', arguments: JSON.stringify({ cell_id: '1', yield_time_ms: YIELD_MS }) }];
    // Asked again at once with Codex's words, the model is still on this request when the harness ends Codex.
    return new Promise(() => {});
  };
  run = await session(t, 'quiet-on-wait', answers, { call });
  const end = await run.end();
  assert.equal(end.status, 'completed', JSON.stringify(end));
  assert.match(request(run.w, run.w.bodies.length - 1), /timed out waiting for/, 'setup: Codex gave up on the host itself');
  assert.deepEqual(run.w.ran, ['slow'], 'made once');
  const records = await run.w.store.read('s1');
  const started = records.filter((r) => r.kind === 'kernel.start' && r.data?.name === 'tool.lookup').map((r) => r.data.stepId);
  assert.equal(started.length, 1, 'one call in the log');
  assert.equal(records.filter((r) => r.kind === 'kernel.end' && r.data?.stepId === started[0]).length, 1, 'ended once');
  assert.match(request(run.w, run.w.bodies.length - 1), /in cell 1 did not finish.*1\. lookup completed\. Its effect is done; it was not run again\./, 'its outcome is told');
  assert.deepEqual(toldAfter, [true], 'told once, after the call had ended');
});

/** Where Codex gives up on the host by itself, it asks the model again at once, and the harness ends it at the line that
 *  says so: the model here is still on that request then, as one is. It answers the one that carries the harness's words. */
const slowTo = (silent, after) => (_k, input) => (TOLD.test(input) ? after : input.includes(silent) ? new Promise(() => {}) : undefined);

test("a host Codex gives up on in its own words: the turn goes on, and the model is told", { skip, timeout: 240_000 }, async (t) => {
  // The host takes the script and never answers: Codex says so itself about a minute in, on its own clock.
  let again = 0;
  const answers = (k, input) => {
    if (k === 0) return [exec('call_silent', LOOKUP)];
    if (TOLD.test(input)) return again++ ? undefined : [exec('call_again', LOOKUP)];
    return input.includes('timed out waiting for execution response') ? new Promise(() => {}) : undefined;
  };
  const run = await session(t, 'opened-hang', answers);
  const end = await run.end();
  assert.equal(end.status, 'completed', JSON.stringify(end));
  assert.ok(run.logs.some((line) => /code-mode host went silent/.test(line)));
  assert.match(JSON.stringify(run.w.bodies.at(-1).body.input), /timed out waiting for execution response/, 'setup: Codex answered in its own words');
  assert.match(output(run.w, run.w.bodies.length - 1, 'call_again'), /found/);
  assert.deepEqual(run.w.ran, ['x']);
  assert.equal(run.w.asked.length, run.w.bodies.length, 'each request asked once');
  assert.equal(run.w.booked.length, run.w.bodies.length, 'each booked once, the one cut off too');
});

test('a stop during the restart: the run ends stopped, and nothing more is asked', { skip, timeout: 120_000 }, async (t) => {
  const gate = Promise.withResolvers();
  const reading = Promise.withResolvers();
  // The rebuilt drive's read of the log is held, so the stop lands while it is rebuilt.
  const writer = (logs) => (inner) => ({
    ...inner,
    read: async () => {
      if (logs.some((line) => /code-mode host went silent/.test(line))) {
        reading.resolve();
        await gate.promise;
      }
      return inner.read();
    },
  });
  const run = await session(t, 'started-hang', [[exec('call_silent', LOOKUP)]], { writer });
  try {
    await run.silence();
    assert.equal(await Promise.race([reading.promise, run.ending]), undefined, 'setup: the drive was rebuilt');
    const stopping = run.s.interrupt();
    gate.resolve();
    await stopping;
  } finally {
    gate.resolve();
  }
  const end = await run.end();
  assert.equal(end.status, 'interrupted', JSON.stringify(end));
  assert.equal(run.w.bodies.length, 1);
  assert.equal(run.w.booked.length, 1);
  assert.deepEqual(run.w.ran, []);
});

test('a cost cap reached by the time of the restart: the next request is refused, not sent', { skip, timeout: 120_000 }, async (t) => {
  let requests = 0;
  const admit = async () => {
    if (++requests > 1) throw Object.assign(new Error('spend_cap_reached: this run is at its cap'), { code: 'spend_cap_reached' });
  };
  const run = await session(t, 'started-hang', [[exec('call_silent', LOOKUP)]], { admit });
  await run.silence();
  const end = await run.end();
  assert.match(String(end.error), /spend_cap_reached/, JSON.stringify(end));
  assert.equal(run.w.bodies.length, 1);
  assert.equal(run.w.booked.length, 1);
});

/** The stand-in app-server: its exec's input is the calls it makes, and `answer` is Codex's own words for it. */
const app = () => ({ standIn: { command: process.execPath, args: [FAKE], env: { FAKE_CODEX_MODEL: 'responses' } } });
const SILENT_WORDS = 'gRPC code-mode host timed out waiting for execution response';
const unanswered = (id) => exec(id, JSON.stringify([{ tool: 'lookup', args: { q: id } }, { answer: SILENT_WORDS }]));

test("Codex's own answer for a silent host, after a nested call: told once, the call not made again", { timeout: 60_000 }, async (t) => {
  const answers = (k, input) => (k === 0 ? [unanswered('call_silent')] : slowTo(SILENT_WORDS, [words('done')])(k, input));
  const run = await session(t, undefined, answers, { app: app() });
  const end = await run.end();
  assert.equal(end.status, 'completed', JSON.stringify(end));
  assert.deepEqual(run.w.ran, ['call_silent']);
  const told = JSON.stringify(run.w.bodies.at(-1).body.input);
  assert.match(told, TOLD);
  assert.match(told, /1\. lookup/);
  assert.equal(told.split('did not finish: its runtime stopped answering').length, 2, 'told once');
  assert.equal(run.w.booked.length, run.w.bodies.length);
});

test("Codex's own answer for a silent host twice in one turn fails it", { timeout: 60_000 }, async (t) => {
  const answers = (k, input) => (k === 0 ? [unanswered('call_silent')] : input.includes('call_again') ? undefined : slowTo(SILENT_WORDS, [unanswered('call_again')])(k, input));
  const run = await session(t, undefined, answers, { app: app() });
  const end = await run.end();
  assert.equal(end.status, 'failed', JSON.stringify(end));
  assert.equal(end.error, `codex-code-mode-host did not run the model's script: Codex answered it with no script status: ${SILENT_WORDS}`);
});

/** The first answer of a turn that has run for more than ten minutes, then `answers`. */
const pastTenMinutes = (t, ...answers) => (k, _input, clock) => {
  if (k === 0) late(t, clock);
  return answers[k];
};

test('past ten minutes with no deadline: a script that asks for a yield of five minutes and answers after four goes on', { skip, timeout: 120_000 }, async (t) => {
  const slow = '// @exec: {"yield_time_ms": 300000}\nawait new Promise((r) => setTimeout(r, 5_000));\ntext("slept");';
  const run = await session(t, undefined, pastTenMinutes(t, [exec('call_slow', slow)]));
  await until(() => run.over() || run.clock.delays().length > 0, 60_000);
  assert.ok(!run.over(), 'setup: the script is with the host');
  run.clock.advance(4 * 60_000);
  const end = await run.end();
  assert.equal(end.status, 'completed', JSON.stringify(end));
  assert.match(output(run.w, 1, 'call_slow'), /slept/);
  assert.deepEqual(run.refused, []);
});

test('past ten minutes with no deadline: a silent host starts app-server anew, the model is told, and the turn completes', { skip, timeout: 120_000 }, async (t) => {
  const run = await session(t, 'started-hang', pastTenMinutes(t, [exec('call_silent', LOOKUP)], [exec('call_again', LOOKUP)]));
  await run.silence();
  const end = await run.end();
  assert.equal(end.status, 'completed', JSON.stringify(end));
  assert.match(output(run.w, 1, 'call_silent'), TOLD);
  assert.match(output(run.w, 2, 'call_again'), /found/);
  bookedOnce(run.w, 3);
});

test('past ten minutes with no deadline: a second silent host in the turn fails it, and the log says `second`', { skip, timeout: 120_000 }, async (t) => {
  const run = await session(t, 'started-hang', pastTenMinutes(t, [exec('call_silent', LOOKUP)], [exec('call_again', LOOKUP)]), { always: true });
  await run.silence();
  await run.silence();
  const end = await run.end();
  assert.equal(end.status, 'failed', JSON.stringify(end));
  assert.match(end.error, FAILED);
  assert.ok(run.logs.some((line) => /app-server is started anew/.test(line)), 'the first one started it anew');
  assert.deepEqual(run.refused, ['second']);
});

test("past ten minutes with no deadline: a call whose line reaches the log 2 s late runs once and isn't declined", { timeout: 60_000 }, async (t) => {
  const call = { type: 'function_call', name: 'lookup', call_id: 'call_late', arguments: JSON.stringify({ q: 'x' }) };
  const lagging = { standIn: { command: process.execPath, args: [FAKE], env: { FAKE_CODEX_MODEL: 'responses', FAKE_CODEX_LAG_MS: '2000' } } };
  const run = await session(t, undefined, pastTenMinutes(t, [call]), { app: lagging });
  const end = await run.end();
  assert.equal(end.status, 'completed', JSON.stringify(end));
  assert.deepEqual(run.w.ran, ['x']);
  assert.deepEqual(run.logs.filter((line) => /declined/.test(line)), []);
});

test('past ten minutes with no deadline: a host call still running as the turn ends is waited for, and let go ten minutes after the wait began', { skip, timeout: 120_000 }, async (t) => {
  const running = Promise.withResolvers();
  t.after(() => running.resolve('done late'));
  const open = script('text(await tools.lookup({ q: "slow" }));');
  const run = await session(t, undefined, pastTenMinutes(t, [exec('call_open', open)]), { call: () => running.promise });
  await until(() => run.over() || run.clock.delays().includes(10 * 60_000), 60_000);
  assert.ok(!run.over(), 'the drive waits for the call');
  assert.deepEqual(run.w.ran, ['slow'], 'setup: the call runs');
  run.clock.advance(10 * 60_000 - 1);
  await new Promise((r) => setTimeout(r, 500));
  assert.ok(!run.over(), 'still waiting a moment before the ten minutes');
  run.clock.advance(1);
  const end = await run.ending;
  assert.equal(end.status, 'completed', JSON.stringify(end));
  running.resolve('done late');
  await run.s.close();
});

/** A turn that has ended with its script's host call still out, past ten minutes, its drive waiting for the call. */
async function waitingForCall(t, call) {
  const stop = new AbortController();
  const open = script('text(await tools.lookup({ q: "slow" }));');
  const run = await session(t, undefined, pastTenMinutes(t, [exec('call_open', open)]), { call, signal: stop.signal });
  await until(() => run.over() || run.clock.delays().includes(10 * 60_000), 60_000);
  assert.ok(!run.over(), 'setup: the drive waits for the call');
  return { run, stop };
}

/** The wait holds at HOST_CALL_STOP_MS - 1 and is over at HOST_CALL_STOP_MS. */
async function letGoAtStopBound(run) {
  await until(() => run.clock.delays().includes(HOST_CALL_STOP_MS), 20_000);
  run.clock.advance(HOST_CALL_STOP_MS - 1);
  await new Promise((r) => setTimeout(r, 500));
  assert.ok(!run.over(), 'still waiting a moment before the stop bound');
  run.clock.advance(1);
  await until(run.over, 10_000);
  assert.deepEqual(run.clock.delays(), [], 'no timer is left');
}

test('a stop during that wait gives a host call that ignores it HOST_CALL_STOP_MS more', { skip, timeout: 120_000 }, async (t) => {
  const running = Promise.withResolvers();
  t.after(() => running.resolve('done late'));
  const { run, stop } = await waitingForCall(t, () => running.promise);
  stop.abort();
  await letGoAtStopBound(run);
  running.resolve('done late');
  await run.end();
});

test("a stop before the model's answer gives a script's host call that ignores it HOST_CALL_STOP_MS", { skip, timeout: 120_000 }, async (t) => {
  const running = Promise.withResolvers();
  t.after(() => running.resolve('done late'));
  const asked = Promise.withResolvers();
  const stop = new AbortController();
  const open = script('text(await tools.lookup({ q: "slow" }));');
  // The script yields with its call out, and the model never answers what it is asked next.
  const answers = (k, _input, clock) => {
    if (k === 0) {
      late(t, clock);
      return [exec('call_open', open)];
    }
    asked.resolve();
    return new Promise(() => {});
  };
  const run = await session(t, undefined, answers, { call: () => running.promise, signal: stop.signal });
  await asked.promise;
  assert.deepEqual(run.w.ran, ['slow'], 'setup: the call runs');
  stop.abort();
  await letGoAtStopBound(run);
  running.resolve('done late');
  await run.end();
});

test('a host call that obeys a stop during that wait ends it at once', { skip, timeout: 120_000 }, async (t) => {
  let told;
  const call = (_args, io) => new Promise((resolve) => { told = io.signal; io.signal.addEventListener('abort', () => resolve('stopped'), { once: true }); });
  const { run, stop } = await waitingForCall(t, call);
  stop.abort();
  await until(run.over, 10_000);
  assert.ok(told.aborted, 'it was told to stop');
  await run.end();
});

/** One drive of the harness as a host runs it: the adapter names no deadline, so these rows open the drive themselves,
 *  the deadline named as `ctx.deadline` (`ctx`) or the World's `getRuntimeDeadline` (`world`), each ms from now. The
 *  model is `answer(k)`'s items over the stand-in app-server. */
async function hosted(t, answer, { ctx, world: runtime, attempt, builtins, env: standInEnv = { FAKE_CODEX_MODEL: 'responses' }, tools = [], more, live } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'agentrun-codex-deadline-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const clock = manualClock();
  const logs = [];
  const refused = [];
  let asked = 0;
  const harness = codexHarness({
    model: CODE,
    test: { command: process.execPath, args: [FAKE] },
    credential: async () => 'provider-secret',
    gatewayUrl: 'https://provider.invalid',
    clock,
    tools,
    ...more,
    ...(builtins ? { builtins: true } : {}),
    log: (message, fields) => {
      logs.push(message);
      if (fields?.refused) refused.push(fields.refused);
    },
    machine: {
      env: standInEnv,
      acquire: localMachine({
        dir,
        proxy: {
          hooks: { beforeRequest: async (request) => ({ turn: 0, of: request.conversation }), afterRequest: async () => {} },
          tools: tools.map((tool) => tool.name),
          price: () => 0,
          fetch: async () => answer(asked++, clock),
        },
      }),
    },
  });
  const stop = new AbortController();
  const signal = stop.signal;
  const now = clock.now();
  const drive = await openDrive({ writer: await memorySessionStore().open('s1'), signal, ...(live ? { live: (event) => live(event, stop) } : {}), ...(attempt ? { attempt } : {}), ...(ctx === undefined ? {} : { deadline: now + ctx }) });
  if (runtime !== undefined) Object.assign(drive.world, { getRuntimeDeadline: async () => new Date(now + runtime) });
  await drive.submit({ id: 'p1', kind: 'prompt', text: 'go' });
  let over = false;
  const driven = harness.drive(drive);
  void driven.then(() => (over = true), () => (over = true));
  // A row that fails midway leaves no drive, and no stand-in, behind.
  t.after(async () => {
    stop.abort();
    await driven.catch(() => {});
  });
  /** How long the silent host is given: the one timer on the adapter's clock. */
  const given = async () => {
    await until(() => over || clock.delays().length > 0, 60_000);
    assert.ok(!over, 'setup: the script is with the host');
    return clock.delays()[0];
  };
  return { drive, driven, clock, logs, refused, given, stop, over: () => over };
}

/** A Responses stream of `items`. */
const answerOf = (items) => {
  const usage = { input_tokens: 10, input_tokens_details: null, output_tokens: 2, output_tokens_details: null, total_tokens: 12 };
  const events = [
    { type: 'response.created', response: { id: 'r1' } },
    ...items.map((item, i) => ({ type: 'response.output_item.done', output_index: i, item: { ...item, id: `c_${i}` } })),
    { type: 'response.completed', response: { id: 'r1', usage } },
  ];
  return new Response(events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(''), { status: 200, headers: { 'content-type': 'text/event-stream' } });
};
/** A model whose first answer is an `exec` that asks for `yieldMs` and that the host never answers. */
const hanging = (yieldMs) => (k) => answerOf(k === 0 ? [exec('call_hang', `// @exec: {"yield_time_ms": ${yieldMs}}\n${JSON.stringify([{ hang: true }])}`)] : [words('done')]);
test('a deadline the host names bounds the silence, and the host is started anew while more than the margin is left', { timeout: 60_000 }, async (t) => {
  const run = await hosted(t, hanging(600_000), { world: 120_000 });
  const ms = await run.given();
  assert.equal(ms, 120_000 + HOST_SILENCE_MS);
  run.clock.advance(ms);
  await assert.rejects(run.driven, /went silent on a script/);
});

test('no fresh start is made with less than the margin left before a named deadline', { timeout: 60_000 }, async (t) => {
  const run = await hosted(t, hanging(600_000), { world: 20_000 });
  const ms = await run.given();
  assert.equal(ms, 20_000 + HOST_SILENCE_MS);
  run.clock.advance(ms);
  await run.driven;
  assert.ok(!run.logs.some((line) => /app-server is started anew/.test(line)));
  assert.ok(run.logs.some((line) => /did not run a script: the turn fails/.test(line)));
});

for (const [why, named] of [['deadline', { world: 20_000 }], ['restarts', { attempt: 2 }]]) test(`a silent host that fails the turn says in the log what refused the fresh start: \`${why}\``, { timeout: 60_000 }, async (t) => {
  const run = await hosted(t, hanging(1_000), named);
  run.clock.advance(await run.given());
  await run.driven;
  assert.deepEqual(run.refused, [why]);
});

for (const [name, named, wanted] of [
  ["the World's, an hour away", { world: 3_600_000 }, 1_800_000],
  ["the drive context's", { ctx: 300_000 }, 300_000],
  ['the earlier of both, the context first', { ctx: 300_000, world: 3_600_000 }, 300_000],
  ["the earlier of both, the World's first", { ctx: 3_600_000, world: 300_000 }, 300_000],
]) test(`the deadline a host names holds as it is, past ten minutes too: ${name}`, { timeout: 60_000 }, async (t) => {
  const run = await hosted(t, hanging(1_800_000), named);
  const ms = await run.given();
  assert.equal(ms, wanted + HOST_SILENCE_MS);
  run.clock.advance(ms);
  await assert.rejects(run.driven, /went silent on a script/);
});

test('a yield longer than a timer holds is waited for as long as one holds', { timeout: 60_000 }, async (t) => {
  const run = await hosted(t, hanging(Number.MAX_SAFE_INTEGER), {});
  const ms = await run.given();
  assert.ok(ms <= 2 ** 31 - 1, `${ms} ms: Node fires such a timer at once`);
  run.clock.advance(ms);
  await assert.rejects(run.driven, /went silent on a script/);
});

test('past ten minutes with no deadline: a built-in command is approved and runs', { timeout: 60_000 }, async (t) => {
  const deltas = () => new Response(`data: ${JSON.stringify({ delta: 'ok' })}\n\ndata: ${JSON.stringify({ delta: '', type: 'response.completed', response: { usage: { input_tokens: 1, output_tokens: 1 } } })}\n\ndata: [DONE]\n\n`, { status: 200, headers: { 'content-type': 'text/event-stream' } });
  const answer = (k, clock) => {
    if (k === 0) late(t, clock);
    return deltas();
  };
  const run = await hosted(t, answer, { builtins: true, env: { FAKE_CODEX_MODEL: 'remote', FAKE_CODEX_SCRIPT: writeScript(t, ['shell echo built']) } });
  await run.driven;
  const effect = run.drive.state().effectOrder.find((e) => e.name === 'tool.shell');
  assert.match(JSON.stringify(effect?.output ?? null), /exit code 0.*built/);
});

/** The stand-in's script file (FAKE_CODEX_SCRIPT): what it does in each turn. */
function writeScript(t, turns) {
  const dir = mkdtempSync(join(tmpdir(), 'agentrun-codex-deadline-script-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, 'script.json'), JSON.stringify(turns));
  return join(dir, 'script.json');
}

/** A drive whose turn ends with a host call that never settles, its end told to the host (`onTurnEnd`, as with a client
 *  attached): the turn's end waits for the call, and the drive's end asks for it again. */
async function leftOpen(t, named = {}, quietMs = 500) {
  const running = Promise.withResolvers();
  t.after(() => running.resolve('done late'));
  let out = false;
  const lookup = { name: 'lookup', description: 'Look a thing up.', inputSchema: { type: 'object' }, replay: 'safe', execute: async () => { out = true; return running.promise; } };
  const together = `together ${JSON.stringify([{ tool: 'lookup', open: true }])}`;
  /** Each end of a turn the host was told. */
  const told = [];
  // The stand-in ends its turn `quietMs` after it asked for the call.
  const run = await hosted(t, () => assert.fail('no model request'), { tools: [lookup], more: { onTurnEnd: () => void told.push('end') }, env: { FAKE_CODEX_SCRIPT: writeScript(t, [together]), FAKE_CODEX_THINK_MS: String(quietMs) }, ...named });
  const waiting = async () => {
    await until(() => run.over() || run.clock.delays().length > 0, 30_000);
    assert.ok(out && !run.over(), 'setup: the drive waits for the call');
  };
  /** Neither a timer on the clock nor a listener on the drive's signal is left. */
  const nothingLeft = () => {
    assert.deepEqual(run.clock.delays(), []);
    assert.equal(getEventListeners(run.drive.signal, 'abort').length, 0);
  };
  /** `ms` on, and no more, the drive is over: nothing after this wait gives the call longer. */
  const letGoAt = async (ms) => {
    run.clock.advance(ms - 1);
    await new Promise((r) => setTimeout(r, 500));
    assert.ok(!run.over(), 'still waiting a moment before');
    run.clock.advance(1);
    await until(run.over, 10_000);
    nothingLeft();
  };
  return { run, told, waiting, letGoAt, nothingLeft, called: () => out, settle: () => running.resolve('done') };
}

test("a stop while a turn's end waits for a host call: the end is told at HOST_CALL_STOP_MS and the drive is over then, with no second wait", { timeout: 60_000 }, async (t) => {
  const { run, told, waiting, letGoAt } = await leftOpen(t);
  await waiting();
  run.stop.abort();
  assert.deepEqual(told, []);
  await letGoAt(HOST_CALL_STOP_MS);
  assert.deepEqual(told, ['end']);
});

test('a stop near a named deadline still gives a running host call HOST_CALL_STOP_MS', { timeout: 60_000 }, async (t) => {
  const { run, waiting, letGoAt } = await leftOpen(t, { world: HOST_CALL_STOP_MS / 2 });
  await waiting();
  run.stop.abort();
  await letGoAt(HOST_CALL_STOP_MS);
});

test("a stop seen at the drive's end after a named deadline has passed gives a running host call HOST_CALL_STOP_MS", { timeout: 60_000 }, async (t) => {
  // The turn is still open when the stop comes, so the drive's end is the first to wait.
  const { run, told, called, letGoAt } = await leftOpen(t, { world: -1_000 }, 60_000);
  await until(called, 30_000);
  run.stop.abort();
  await until(() => run.over() || run.clock.delays().length > 0, 20_000);
  await letGoAt(HOST_CALL_STOP_MS);
  assert.deepEqual(told, [], "setup: no turn's end waited first");
});

test("a host call that never settles is waited for ten minutes at the turn's end, and not again at the drive's end", { timeout: 60_000 }, async (t) => {
  const { run, told, waiting, letGoAt } = await leftOpen(t);
  await waiting();
  assert.deepEqual(told, []);
  await letGoAt(10 * 60_000);
  assert.deepEqual(told, ['end']);
});

/** A drive of two turns: the first one's host call never settles and is given up at that turn's end; the second turn's own
 *  call, a script's, runs beside it and is still out as that turn ends, its wait begun. */
async function secondTurn(t) {
  const hung = Promise.withResolvers();
  const next = Promise.withResolvers();
  t.after(() => (hung.resolve('done late'), next.resolve('done late')));
  const asked = [];
  const lookup = { name: 'lookup', description: 'Look a thing up.', inputSchema: { type: 'object' }, replay: 'safe', execute: async ({ q }) => { asked.push(q); return q === 'hung' ? hung.promise : next.promise; } };
  const turns = [{ tool: 'lookup', args: { q: 'hung' }, open: true }, { tool: 'lookup', args: { q: 'next' }, open: true, nested: true }].map((call) => `together ${JSON.stringify([call])}`);
  const told = [];
  const run = await hosted(t, () => assert.fail('no model request'), { tools: [lookup], more: { onTurnEnd: () => void told.push('end') }, env: { FAKE_CODEX_SCRIPT: writeScript(t, turns), FAKE_CODEX_THINK_MS: '500' } });
  const waiting = async () => {
    await until(() => run.over() || run.clock.delays().length > 0, 30_000);
    assert.ok(!run.over(), 'setup: the drive waits');
    assert.deepEqual(run.clock.delays(), [10 * 60_000]);
  };
  await waiting();
  await run.drive.submit({ id: 'p2', kind: 'followUp', text: 'go on' });
  run.clock.advance(10 * 60_000);
  await until(() => told.length === 1, 30_000);
  await waiting();
  assert.deepEqual(asked, ['hung', 'next'], 'setup: both calls run');
  /** Neither a timer on the clock nor a listener on the drive's signal is left. */
  const nothingLeft = () => {
    assert.deepEqual(run.clock.delays(), []);
    assert.equal(getEventListeners(run.drive.signal, 'abort').length, 0);
  };
  return { run, told, nothingLeft, answer: () => next.resolve('found it') };
}

test("a later turn's host call gets its own ten minutes, its answer is taken, and the call given up before adds no wait", { timeout: 60_000 }, async (t) => {
  const { run, told, nothingLeft, answer } = await secondTurn(t);
  run.clock.advance(10 * 60_000 - 1);
  await new Promise((r) => setTimeout(r, 500));
  assert.deepEqual(told, ['end'], 'still waiting a moment before its ten minutes are over');
  answer();
  await until(run.over, 10_000);
  assert.deepEqual(told, ['end', 'end']);
  nothingLeft();
  const taken = [...run.drive.state().effects.values()].find((effect) => effect.input?.q === 'next');
  assert.match(JSON.stringify(taken?.output), /found it/);
});

test("a stop during a later turn's wait, after a call was given up, ends it in HOST_CALL_STOP_MS", { timeout: 60_000 }, async (t) => {
  const { run, told, nothingLeft } = await secondTurn(t);
  run.stop.abort();
  run.clock.advance(HOST_CALL_STOP_MS - 1);
  await new Promise((r) => setTimeout(r, 500));
  assert.ok(!run.over(), 'still waiting a moment before');
  run.clock.advance(1);
  await until(run.over, 10_000);
  assert.deepEqual(told, ['end', 'end']);
  nothingLeft();
});

test('a host call that settles during the wait leaves no timer and no listener behind', { timeout: 60_000 }, async (t) => {
  const { run, waiting, nothingLeft, settle } = await leftOpen(t);
  await waiting();
  settle();
  await run.driven;
  nothingLeft();
});
