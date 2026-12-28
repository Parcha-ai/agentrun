// The waits at a drive's end (harness.ts) clear their timer once they are over: the drain of the CLI's last messages,
// and the wait for its exit. On the scripted Agent SDK (./testing). No key, no network.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test as nodeTest } from 'node:test';
import { memorySessionStore } from '@parcha/agentrun-kernel/testing';
import { claudeAgentAdapter } from '@parcha/agentrun-harness-claude';
import { fakeSdk } from '@parcha/agentrun-harness-claude/testing';

process.env.AGENTRUN_CLAUDE_AGENT_STANDIN = '1';
const test = (name, fn) => nodeTest(name, { timeout: 60_000 }, fn);
const never = new Promise(() => {});
/** Set by harness.ts itself, not by what a wait calls into (the store's own timer, as the SDK mirrors its last lines). */
const own = (timer) => /harness\.js/.test(timer.stack.split('\n')[2]);
const inDrain = (timer) => own(timer) && /\bat drain \(/.test(timer.stack);
/** The wait for the CLI's exit. The two bounded waits after it are as long, and unref'd. */
const atExit = (timer) => own(timer) && timer.ms === 2000 && !timer.unref && !inDrain(timer);

/** Every timer set until the row ends, with its stack and how it ended. The first one `early` picks fires at once. */
function watchTimers(t, early = () => false) {
  const real = { setTimeout, clearTimeout };
  t.after(() => Object.assign(globalThis, real));
  const timers = [];
  let hurried = false;
  globalThis.setTimeout = (fn, ms, ...args) => {
    const timer = { ms, stack: new Error().stack, state: 'set', unref: false };
    const now = !hurried && early(timer);
    hurried ||= now;
    timer.handle = real.setTimeout(() => { timer.state = 'fired'; fn(...args); }, now ? 0 : ms);
    const unref = timer.handle.unref;
    timer.handle.unref = function () { timer.unref = true; return unref.call(this); };
    timers.push(timer);
    return timer.handle;
  };
  globalThis.clearTimeout = (handle) => {
    const timer = timers.find((one) => one.handle === handle);
    if (timer?.state === 'set') timer.state = 'cleared';
    real.clearTimeout(handle);
  };
  return timers;
}

/** One turn to its drive's end. The CLI says three more messages after its input closed, then `last()` answers; its
 *  process ends only when it is killed, by `onClose` or by the machine's own close. */
async function oneTurn(t, { last = async () => ({ done: true, value: undefined }), onClose = (child) => child.kill('SIGTERM') } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'agentrun-claude-waits-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const sdk = fakeSdk({ mirrorLagMs: 10 });
  const query = ({ prompt, options }) => {
    let child;
    const spawnClaudeCodeProcess = (run) => (child = options.spawnClaudeCodeProcess({ ...run, args: ['-e', 'process.stdin.resume(); setInterval(() => {}, 1000)'] }));
    const inner = sdk.query({ prompt, options: { ...options, spawnClaudeCodeProcess } });
    let more = 3;
    const next = async () => {
      const r = await inner.next();
      if (!r.done) return r;
      return more-- > 0 ? { done: false, value: { type: 'system', subtype: 'late' } } : last();
    };
    return { [Symbol.asyncIterator]: () => ({ next }), close: () => { inner.close(); onClose(child); } };
  };
  const adapter = claudeAgentAdapter({
    model: 'claude-test',
    provider: { origin: 'http://127.0.0.1:9', credential: () => 'provider-secret' },
    price: () => 0,
    sessionsDir: join(root, 'sessions'),
    standIn: { command: process.execPath },
    sdk: { ...sdk, query },
  });
  const store = memorySessionStore();
  const spec = { key: 'step:waits', label: 'task', system: [], tools: [], context: 'fresh' };
  const models = { beforeRequest: async () => {}, afterRequest: async () => {} };
  const session = await adapter.open(spec, { store, writer: await store.open(spec.key), models, signal: new AbortController().signal, onEvent: () => {} });
  t.after(() => session.close());
  await session.send('hello');
  assert.equal((await session.turnEnd()).status, 'completed');
}
const states = (timers) => timers.map((timer) => timer.state);

for (const [how, last] of [['end', undefined], ['fail', async () => { throw new Error('the stream broke'); }]]) {
  test(`the CLI's last messages, read until they ${how}, leave no timer set`, async (t) => {
    const timers = watchTimers(t);
    await oneTurn(t, { last });
    assert.deepEqual(states(timers.filter(inDrain)), Array(4).fill('cleared'), 'one wait per message and one for the end');
  });
}

test("the wait for the CLI's exit leaves no timer set once it exited", async (t) => {
  const timers = watchTimers(t);
  await oneTurn(t);
  assert.deepEqual(states(timers.filter(atExit)), ['cleared']);
});

test('last messages that never end are waited for up to the limit', async (t) => {
  let waits = 0;
  const timers = watchTimers(t, (timer) => inDrain(timer) && ++waits === 4);
  await oneTurn(t, { last: () => never });
  const drains = timers.filter(inDrain);
  assert.equal(drains.length, 4);
  assert.equal(drains[3].state, 'fired');
  assert.ok(drains.every(({ ms }, i) => ms > 0 && ms <= (drains[i - 1]?.ms ?? 10_000)), 'one limit of 10 s for them all');
});

test('a CLI that does not exit is waited for up to the limit', async (t) => {
  const timers = watchTimers(t, atExit);
  await oneTurn(t, { onClose: () => {} });
  assert.deepEqual(states(timers.filter(atExit)), ['fired']);
});
