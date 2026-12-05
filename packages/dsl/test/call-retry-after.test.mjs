// A call's retry honors the provider's Retry-After. A host that parsed one passes it as `retryAfterMs`
// on the EffectFailure; the next attempt waits the longer of it and the linear backoff_s × attempt,
// the poll window still caps the wait, and the attempt's effect.failed event carries it as
// retry_after_ms. A failure without it waits exactly as before. The waits run on faked timers and a
// faked Date, so a test reads the clock at each attempt instead of sleeping.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { runWorkflow, EffectFailure } from '../dist/index.js';

const schemas = {
  Job: { type: 'object', required: ['status'], properties: { status: { type: 'string' } } },
  Out: { type: 'object', required: ['status'], properties: { status: { type: 'string' } } },
};
const submit = (extra) => ({ node: 'call', label: 'submit', via: 'tool', tool: 'jobs.submit', args: {}, out: 'Job', as: 'job', deadline_s: 5, ...extra });
const flow = (call) => ({ v: 2, name: 'retry-after', schemas, output: { schemaId: 'Out', path: 'final' }, root: { node: 'chain', steps: [call, { node: 'code', label: 'finish', code: '(s) => ({ final: { status: s.job.status } })' }] } });
const flush = async () => { for (let i = 0; i < 20; i += 1) await new Promise((resolve) => setImmediate(resolve)); };
const rateLimited = (retryAfterMs) => new EffectFailure('rate limited', 'http_429', retryAfterMs === undefined ? {} : { retryAfterMs });

// Runs the flow on faked timers. `failures[i]` is what attempt i + 1 throws; past the list the call succeeds.
const start = (t, call, failures, deps = {}) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const starts = [];
  const events = [];
  let settled = false;
  const run = runWorkflow(flow(call), {}, {
    onEvent: (event) => { if (event.type === 'effect.failed') events.push(event.detail); },
    runEffect: async ({ attempt }) => {
      starts.push(Date.now());
      if (attempt <= failures.length) throw failures[attempt - 1];
      return { status: 'done' };
    },
    ...deps,
  });
  run.then(() => { settled = true; }, () => { settled = true; });
  const advance = async (ms) => { t.mock.timers.tick(ms); await flush(); };
  return { run, starts, events, advance, settled: () => settled };
};

test('a Retry-After longer than the linear backoff holds the next attempt until it ends', async (t) => {
  const { run, starts, advance } = start(t, submit({ retry: { attempts: 2, backoff_s: 1 } }), [rateLimited(3000)]);
  await flush();
  assert.deepEqual(starts, [0]);
  await advance(2999);
  assert.deepEqual(starts, [0], 'no second attempt before the Retry-After ends (the linear wait was 1000 ms)');
  await advance(1);
  assert.deepEqual(starts, [0, 3000]);
  assert.equal((await run).status, 'complete');
});

test('without a Retry-After the linear backoff is unchanged: backoff_s × attempt', async (t) => {
  const { run, starts, advance } = start(t, submit({ retry: { attempts: 3, backoff_s: 1 } }), [rateLimited(), rateLimited()]);
  await flush();
  await advance(999);
  assert.deepEqual(starts, [0]);
  await advance(1);
  assert.deepEqual(starts, [0, 1000]);
  await advance(1999);
  assert.deepEqual(starts, [0, 1000]);
  await advance(1);
  assert.deepEqual(starts, [0, 1000, 3000]);
  assert.equal((await run).status, 'complete');
});

test('a Retry-After shorter than the linear backoff keeps the linear wait', async (t) => {
  const { run, starts, advance } = start(t, submit({ retry: { attempts: 2, backoff_s: 1 } }), [rateLimited(200)]);
  await flush();
  await advance(200);
  assert.deepEqual(starts, [0], 'a short Retry-After never shortens the author\'s backoff');
  await advance(800);
  assert.deepEqual(starts, [0, 1000]);
  assert.equal((await run).status, 'complete');
});

test('the poll window caps a Retry-After that outlasts it: the call times out at the window, with no attempt past it', async (t) => {
  const poll = { until: { predicate: 'field_equals', path: 'status', value: 'done' }, interval_s: 1, deadline_s: 10 };
  const hour = 3_600_000;
  const { run, starts, advance, settled } = start(t, submit({ retry: { attempts: 3, backoff_s: 1 }, poll }), [rateLimited(hour), rateLimited(hour), rateLimited(hour)]);
  await flush();
  await advance(9999);
  assert.deepEqual(starts, [0], 'no attempt inside the Retry-After');
  assert.equal(settled(), false);
  await advance(1);
  await assert.rejects(run, /poll exceeded its 10s deadline/);
  assert.deepEqual(starts, [0], 'the window ended before the Retry-After did, so nothing was sent again');
});

test('the effect.failed event carries retry_after_ms when the failure has one, and only then', async (t) => {
  const { run, events, advance } = start(t, submit({ retry: { attempts: 3, backoff_s: 0 } }), [rateLimited(0), rateLimited()]);
  await flush();
  await advance(0);
  await advance(0);
  assert.equal((await run).status, 'complete');
  assert.equal(events.length, 2);
  assert.equal(events[0].retry_after_ms, 0);
  assert.equal(events[0].retrying, true);
  assert.equal('retry_after_ms' in events[1], false);
});

test('the event carries retry_after_ms on the last attempt too, when nothing retries', async (t) => {
  const { run, events } = start(t, submit({ retry: { attempts: 1 } }), [rateLimited(2500)]);
  await flush();
  await assert.rejects(run, /rate limited/);
  assert.equal(events.length, 1);
  assert.equal(events[0].retry_after_ms, 2500);
  assert.equal(events[0].retrying, false);
});

test('retryAfterMs keeps a finite number >= 0 and drops anything else', () => {
  assert.equal(new EffectFailure('x', 'http_429', { retryAfterMs: 1500 }).retryAfterMs, 1500);
  assert.equal(new EffectFailure('x', 'http_429', { retryAfterMs: 0 }).retryAfterMs, 0);
  for (const bad of [-1, Number.NaN, Number.POSITIVE_INFINITY, '3000', null]) assert.equal(new EffectFailure('x', 'http_429', { retryAfterMs: bad }).retryAfterMs, undefined, String(bad));
  assert.equal(new EffectFailure('x', 'http_429').retryAfterMs, undefined);
});

test('a stop during a long Retry-After wait ends the run at once', async (t) => {
  const stop = new AbortController();
  const { run, starts } = start(t, submit({ retry: { attempts: 2, backoff_s: 1 } }), [rateLimited(3_600_000)], { signal: stop.signal });
  await flush();
  stop.abort(new Error('the host stopped the run'));
  await assert.rejects(run, /the host stopped the run/);
  assert.deepEqual(starts, [0]);
});
