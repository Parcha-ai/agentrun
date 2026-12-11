import assert from 'node:assert/strict';
import { appendFileSync } from 'node:fs';
import { setImmediate as turn } from 'node:timers/promises';
import { test } from 'node:test';
import { EffectFailure, EffectOutcomeUnknownError, runWorkflow } from '../dist/index.js';
import { memoryStore, openRecovery, recoveryBound, withRecovery } from '../dist/recovery/index.js';
import { interruptionOf, moveEffectAttempt } from '../dist/workflow-effect-attempt.js';

const workflow = (extra = {}) => ({
  v: 2, name: 'attempts', schemas: { Any: { type: 'object' } }, output: { schemaId: 'Any' },
  root: { node: 'call', label: 'save', via: 'tool', tool: 'fixture.save', args: {},
    out: 'Any', as: 'saved', deadline_s: 1, retry: { attempts: 2, on: ['timeout'], backoff_s: 0 }, ...extra },
});
const poll = { interval_s: 0.1, deadline_s: 1, until: { predicate: 'in', path: 'status', values: ['done'] } };
const deferred = () => Promise.withResolvers();
const outcomeOf = promise => promise.then(value => ({ value }), error => ({ error }));

function capture(name, ...records) {
  const path = process.env.WORKFLOW_EFFECT_ATTEMPT_CAPTURE;
  if (path) appendFileSync(path, JSON.stringify([name, ...records], (_, value) =>
    value instanceof Error ? { name: value.name, message: value.message, ...value } : value) + '\n');
}

function clock(t) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 10_000 });
  t.mock.method(performance, 'now', () => Date.now() - 10_000);
  return t.mock.timers;
}

for (const [name, interruption, read, cooperative, rejected] of [
  ['deadline-cut unknown write dispatches once', 'deadline', false, false, false],
  ['cancelled write retains late rejection', 'cancelled', false, false, true],
  ['synchronous abort listener settles before the drain check', 'deadline', false, true, false],
  ['abandoned read retries and keeps only the retry result', 'deadline', true, false, false],
]) {
  test(name, async t => {
    const time = clock(t);
    const trace = [];
    const schedule = globalThis.setImmediate;
    t.mock.method(globalThis, 'setImmediate', (fn, ...args) => {
      trace.push(['schedule-interruption-check']);
      return schedule(() => { trace.push(['interruption-check']); fn(...args); });
    });
    const host = new AbortController();
    const first = deferred();
    const dispatched = deferred();
    const lateValue = { late: true };
    const lateError = { message: 'late adapter failure' };
    const seen = [];
    let held = 0;
    const running = outcomeOf(runWorkflow(workflow(), {}, {
      signal: host.signal, held: () => held, effectOf: () => read ? 'read' : 'write',
      runEffect({ signal, attempt, idempotencyKey, readOnly }) {
        seen.push(idempotencyKey);
        trace.push(['dispatch', attempt, idempotencyKey, readOnly]);
        if (attempt === 2) return Promise.resolve({ retry: true });
        signal.addEventListener('abort', () => {
          trace.push(['abort', attempt]);
          if (cooperative) first.reject(new EffectFailure('adapter cooperated', 'timeout'));
        }, { once: true });
        dispatched.resolve();
        return first.promise;
      },
      onEvent(event) {
        trace.push(event);
        if (event.type === 'effect.late_settled') throw new Error('observer failed');
      },
    }));
    await dispatched.promise;
    if (interruption === 'cancelled') host.abort(new Error('operator cancelled'));
    else {
      held = 25;
      time.tick(1_000);
      assert.ok(!trace.some(entry => Array.isArray(entry) && entry[0] === 'abort'), 'held time extends the deadline');
      time.tick(25);
    }
    await turn();
    time.tick(1);
    const delivered = await Promise.race([running, turn()]);
    assert.ok(delivered, 'the caller outcome arrives before the late packet');
    const { value, error } = delivered;
    assert.equal(seen.length, cooperative || read ? 2 : 1, 'effect dispatch count');
    assert.equal(new Set(seen).size, 1, 'a retry keeps the idempotency key');
    assert.deepEqual(trace.filter(Array.isArray).slice(0, 3).map(row => row[0]),
      ['dispatch', 'abort', 'schedule-interruption-check']);
    const failed = trace.find(event => event.type === 'effect.failed')?.detail;
    if (cooperative || read) {
      assert.deepEqual(value?.state.saved, { retry: true });
      assert.deepEqual([failed.retry_class, failed.retrying, failed.outcome],
        ['timeout', true, read ? 'abandoned' : undefined]);
    } else {
      assert.ok(error instanceof EffectOutcomeUnknownError);
      assert.deepEqual([error.interruption, failed.retrying, failed.outcome, host.signal.aborted],
        [interruption, false, 'unknown', interruption === 'cancelled']);
    }

    const settlement = error?.settlement;
    if (rejected) first.reject(lateError);
    else if (!cooperative) first.resolve(lateValue);
    await turn();
    const late = trace.filter(event => event.type === 'effect.late_settled');
    assert.equal(late.length, cooperative ? 0 : 1, 'late settlement is evidence only');
    if (late.length) assert.deepEqual(late[0].detail,
      { via: 'tool', attempt: 1, idempotency_key: seen[0], interruption, ...(read ? { effect: 'read', abandoned: true } : {}),
        ...(rejected ? { status: 'rejected', reason: lateError } : { status: 'fulfilled', value: lateValue }) });
    const evidence = settlement && await settlement;
    if (settlement) {
      assert.equal(error.settlement, settlement);
      assert.deepEqual(evidence, rejected ? { status: 'rejected', reason: lateError } : { status: 'fulfilled', value: lateValue });
    }
    capture(name, trace, value, error, evidence);
  });
}

for (const retry of [true, false]) {
  const name = retry ? 'poll expiry preserves retry intent but dispatches nothing' : 'next poll check refuses before dispatch at expiry';
  test(name, async t => {
    const time = clock(t);
    const trace = [];
    const unavailable = new EffectFailure('adapter timed out', 'timeout');
    let calls = 0;
    const running = outcomeOf(runWorkflow(workflow({ poll }), {}, {
      runEffect: async () => {
        trace.push(['dispatch', ++calls]);
        if (retry) throw unavailable;
        return { status: calls === 1 ? 'waiting' : 'done' };
      },
      onEvent(event) {
        trace.push(event);
        if ((retry && event.type === 'effect.failed') || (!retry && event.type === 'effect.poll' && event.detail.settled === null)) {
          time.setTime(11_000);
        }
      },
    }));
    await turn();
    time.tick(retry ? 1 : 100);
    const { error } = await running;
    assert.equal(calls, 1, 'poll dispatch count');
    if (retry) {
      assert.equal(error, unavailable);
      assert.equal(trace.find(event => event.type === 'effect.failed').detail.retrying, true);
    } else assert.match(error?.message, /poll exceeded its 1s deadline after 2 check/);
    capture(name, trace, error);
  });
}

test('expired recovery reads its receipt and admits no new check', async t => {
  const time = clock(t);
  const trace = [];
  const doc = workflow({ poll });
  const store = memoryStore();
  let calls = 0;
  for (const resume of [false, true]) {
    const driver = await openRecovery(store, doc, { key: 'fixture', afterAdmit: async () => { trace.push(['admit']); } });
    try {
      const deps = withRecovery(driver, {
        runEffect: async ({ idempotencyKey }) => {
          trace.push(['dispatch', ++calls, idempotencyKey]);
          return { status: 'waiting' };
        },
        onEvent: event => trace.push(event),
      });
      if (!resume) deps.recovery = { ...deps.recovery, wait: () => Promise.reject(new Error('stopped between checks')) };
      const running = outcomeOf(runWorkflow(doc, {}, deps));
      if (resume) {
        await turn();
        time.tick(1);
      }
      const { error } = await running;
      if (resume) assert.equal(error?.code, 'FROZEN_EFFECT_DEADLINE');
      else assert.match(error?.message, /stopped between checks/);
      trace.push(error);
    } finally {
      await driver.close();
    }
    const journal = await store.open(recoveryBound(doc));
    try {
      assert.deepEqual(journal.effects().map(effect => effect.status), ['completed']);
      trace.push(journal.effects());
    } finally {
      await journal.close();
    }
    time.tick(1_001);
  }
  assert.equal(calls, 1, 'only the original check can dispatch');
  assert.equal(trace.filter(row => Array.isArray(row) && row[0] === 'admit').length, 1, 'only the original check is admitted');
  capture('expired recovery', trace);
});

for (const retracts of [true, false]) {
  const name = retracts ? 'durable read retracts at the cut and can resume' : 'durable read without retract stays unknown';
  test(name, async t => {
    const time = clock(t);
    const trace = [];
    const doc = workflow();
    const inner = memoryStore();
    const store = { open: async bound => {
      const journal = await inner.open(bound);
      if (retracts) return journal;
      return new Proxy(journal, { get: (target, key) => key === 'retract' ? undefined : Reflect.get(target, key, target) });
    } };
    let calls = 0;
    const first = deferred();
    const dispatched = deferred();
    for (const resume of [false, true]) {
      const driver = await openRecovery(store, doc, { key: 'fixture', afterAdmit: async () => { trace.push(['admit']); } });
      try {
        const running = outcomeOf(runWorkflow(doc, {}, withRecovery(driver, {
          effectOf: () => 'read',
          runEffect: async ({ idempotencyKey, effect, readOnly }) => {
            trace.push(['dispatch', ++calls, idempotencyKey, effect, readOnly]);
            if (resume) return { saved: true };
            dispatched.resolve();
            return first.promise;
          },
          onEvent: event => trace.push(event),
        })));
        if (!resume) {
          await dispatched.promise;
          time.tick(1_000);
        }
        const { error, value } = await running;
        if (resume && retracts) assert.deepEqual(value?.state.saved, { saved: true });
        else assert.equal(error?.code, resume ? 'FROZEN_EFFECT_UNKNOWN' : retracts ? 'effect_timeout' : 'effect_outcome_unknown');
        if (!resume) {
          first.resolve({ late: true });
          await turn();
        }
        trace.push([error, value]);
      } finally { await driver.close(); }
      const journal = await store.open(recoveryBound(doc));
      try {
        const notes = journal.notes().filter(note => note.kind === 'effect_retracted');
        assert.equal(notes.length, retracts ? 1 : 0);
        assert.deepEqual(journal.effects().map(effect => effect.status),
          retracts ? (resume ? ['completed'] : []) : ['unknown']);
        trace.push([journal.effects(), notes]);
      } finally { await journal.close(); }
    }
    assert.equal(calls, retracts ? 2 : 1);
    capture(name, trace);
  });
}

test('effect attempt state by event', () => {
  const settlement = { status: 'fulfilled', value: { saved: true } };
  const pending = { status: 'pending' };
  const settled = { status: 'settled', settlement };
  const unknown = { status: 'unknown', error: new Error('unknown') };
  const abandoned = { status: 'abandoned', interruption: 'deadline', error: new Error('read cut') };
  const late = cut => ({ status: 'late-settled', cut, settlement });
  const moved = state => ({ status: 'moved', state });
  const ignored = { status: 'ignored' };
  const invalid = { status: 'invalid' };
  for (const [state, onSettle, onDrain, cut] of [
    [pending, moved(settled), moved(unknown), undefined],
    [settled, invalid, ignored, undefined],
    [unknown, moved(late(unknown)), ignored, unknown],
    [abandoned, moved(late(abandoned)), ignored, abandoned],
    [late(unknown), invalid, ignored, unknown],
    [late(abandoned), invalid, ignored, abandoned],
  ]) {
    assert.deepEqual(moveEffectAttempt(state, { type: 'settle', settlement }), onSettle, `${state.status} × settle`);
    const interrupted = () => {
      assert.equal(state, pending, 'only a pending attempt creates the cut');
      return unknown;
    };
    assert.deepEqual(moveEffectAttempt(state, { type: 'drain', interrupted }), onDrain, `${state.status} × drain`);
    assert.equal(interruptionOf(state), cut, `${state.status} keeps the original cut`);
  }
  assert.deepEqual(moveEffectAttempt(pending, { type: 'drain', interrupted: () => abandoned }), moved(abandoned));
});
