// A code-mode host that goes silent ends its script, not the run. The pinned binary and its real host through the adapter,
// with a scripted Responses provider behind the session's proxy; the host is silent through a stand-in in its place or
// before it (code-mode-stand-in-host.mjs) on its first start, and is the real one from its next. The harness's bound on a
// silent host is timed on a clock the test moves (`clock`), so no row waits it out; one row waits out Codex's own, which no
// clock of the adapter's moves. The rows on the stand-in app-server (fake-app-server.mjs) give Codex's answer as it words it.
//
// The harness starts app-server anew (`Restart`, within APP_SERVER_RESTARTS), resumes the thread and tells the model the
// script did not finish and which of its calls are on record; none is made again. Once in a turn: a second silence fails it.
//
// Without the binary these skip; with AGENTRUN_CODEX_REQUIRE_BINARY=1 (CI) a missing or different binary fails.
import assert from 'node:assert/strict';
import { chmodSync, copyFileSync, existsSync, linkSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { env } from 'node:process';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { HOST_SILENCE_MS } from '../dist/code-mode.js';
import { binary, CODE, skip, until, words, world } from './children-world.mjs';

env.AGENTRUN_CODEX_STANDIN = '1';
const STAND_IN_HOST = fileURLToPath(new URL('./code-mode-stand-in-host.mjs', import.meta.url));
const FAKE = fileURLToPath(new URL('./fake-app-server.mjs', import.meta.url));

const YIELD_MS = 1_000;
const script = (body) => `// @exec: {"yield_time_ms": ${YIELD_MS}}\n${body}`;
const exec = (callId, input) => ({ type: 'custom_tool_call', name: 'exec', call_id: callId, input });
const LOOKUP = script('text(await tools.lookup({ q: "x" }));');
const TOLD = /did not finish: its runtime stopped answering and was started anew/;
const FAILED = new RegExp(`^codex-code-mode-host did not run the model's script: the host left it unanswered for ${Math.round((YIELD_MS + HOST_SILENCE_MS) / 1000)} s$`);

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
async function session(t, mode, answers, { always, call, admit, writer, app } = {}) {
  const clock = manualClock();
  const logs = [];
  const host = mode ? hostDir(t, mode, { always }) : undefined;
  const w = world(t, CODE, async (_who, k, body) => (typeof answers === 'function' ? answers(k, JSON.stringify(body.input)) : answers[k]) ?? [words('done')], { subagents: false, call, admit, more: { ...(host?.options ?? {}), ...(app ?? {}), clock, log: (message) => logs.push(message) } });
  host?.swap();
  if (writer) w.writer = writer(logs);
  const s = await w.open_();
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
  return { w, s, logs, clock, silence, end, ending };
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
