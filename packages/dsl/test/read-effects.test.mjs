// A call the host says only reads (deps.effectOf answers "read" for it) changes nothing outside the run, so when a stop
// or its deadline cuts it before it settles it is abandoned, never an effect whose outcome is unknown: a sibling failure
// says nothing of it ("uncertain; reconcile"), and its own deadline is a timeout its retry may take. Only the host says
// so, and only of a `via: "tool"` call: `shell` and `executor` run the author's code and are writes whatever it answers.
import assert from 'node:assert/strict';
import test from 'node:test';
import { EffectOutcomeUnknownError, runWorkflow } from '../dist/index.js';

const deferred = () => { let resolve; const promise = new Promise((r) => { resolve = r; }); return { promise, resolve }; };
const SCHEMAS = { In: { type: 'object', properties: { docs: { type: 'array' } } }, Any: { type: 'object' } };
const call = (label, tool, extra = {}) => ({ node: 'call', label, via: 'tool', tool, args: {}, out: 'Any', as: label, deadline_s: 120, ...extra });
const readsOnly = ({ tool }) => (tool === 'pdf_pages' ? 'read' : 'write');

/** A parallel whose first branch fails once the second's call is in flight; that call never settles. */
function fanOut(second) {
  const workflow = { v: 2, name: 'fan-out', schemas: SCHEMAS, output: { schemaId: 'Any' }, root: { node: 'parallel', label: 'all', branches: [call('first', 'fail'), second] } };
  const inFlight = deferred(), never = deferred();
  const seen = [];
  const runEffect = async (params) => {
    seen.push([params.node.label, params.readOnly]);
    if (params.node.label === 'first') { await inFlight.promise; throw new Error('the first branch failed'); }
    inFlight.resolve();
    return never.promise;
  };
  return { workflow, runEffect, seen, settle: () => never.resolve({}) };
}

test('a failing branch beside a cut read says its own words alone: no uncertain effect, nothing to reconcile', async () => {
  const run = fanOut(call('pages', 'pdf_pages'));
  let failure;
  await assert.rejects(runWorkflow(run.workflow, {}, { runEffect: run.runEffect, effectOf: readsOnly }), (error) => { failure = error; return true; });
  assert.equal(failure.message, 'the first branch failed');
  assert.ok(!(failure instanceof AggregateError), 'no sibling effect is uncertain');
  assert.deepEqual(run.seen.find(([label]) => label === 'pages'), ['pages', true], 'the host is told the call reads');
  assert.deepEqual(run.seen.find(([label]) => label === 'first'), ['first', undefined], 'a write is told nothing');
  run.settle();
});

test('the same cut call with no effectOf, or one effectOf calls a write, is still uncertain (the control)', async () => {
  for (const deps of [{}, { effectOf: () => 'write' }, { effectOf: () => { throw new Error('host broke'); } }, { effectOf: () => 'READ' }]) {
    const run = fanOut(call('pages', 'pdf_pages'));
    let failure;
    await assert.rejects(runWorkflow(run.workflow, {}, { runEffect: run.runEffect, ...deps }), (error) => { failure = error; return true; });
    assert.equal(failure.message, 'the first branch failed (1 sibling effect is uncertain; reconcile each effect before retrying)', JSON.stringify(Object.keys(deps)));
    assert.ok(failure.errors.slice(1).every((error) => error instanceof EffectOutcomeUnknownError));
    run.settle();
  }
});

test('shell and executor calls are writes whatever effectOf answers: the author\'s code can do anything', async () => {
  for (const second of [
    { node: 'call', label: 'script', via: 'shell', command: 'true', as: 'script', deadline_s: 120 },
    { node: 'call', label: 'code', via: 'executor', code: 'return {}', out: 'Any', as: 'code', deadline_s: 120 },
  ]) {
    const run = fanOut(second);
    let failure;
    await assert.rejects(runWorkflow(run.workflow, {}, { runEffect: run.runEffect, effectOf: () => 'read' }), (error) => { failure = error; return true; });
    assert.match(failure.message, /1 sibling effect is uncertain/, second.via);
    assert.equal(run.seen.find(([label]) => label === second.label)[1], undefined, `${second.via} is never told it reads`);
    run.settle();
  }
});

test('a read cut by its own deadline is a timeout its retry takes, and the late answer is evidence only', async () => {
  const workflow = { v: 2, name: 'slow', schemas: SCHEMAS, output: { schemaId: 'Any' }, root: call('pages', 'pdf_pages', { deadline_s: 0.05, retry: { attempts: 2, on: ['timeout'], backoff_s: 0 } }) };
  for (const late of [{ status: 'fulfilled', value: { pages: 9 } }, { status: 'rejected', reason: new Error('the late read failed') }]) {
    let calls = 0;
    const events = [];
    const first = deferred();
    const runEffect = async () => (++calls === 1 ? first.promise.then((settle) => settle()) : { pages: 1 });
    const out = await runWorkflow(workflow, {}, { runEffect, effectOf: readsOnly, onEvent: (event) => events.push(event) });
    assert.equal(out.status, 'complete');
    assert.equal(calls, 2, 'the timeout was retried');
    const failed = events.find((event) => event.type === 'effect.failed');
    assert.deepEqual([failed.detail.retry_class, failed.detail.retrying, failed.detail.outcome, failed.detail.effect, failed.detail.attempt], ['timeout', true, 'abandoned', 'read', 1]);
    // The abandoned first attempt answers after the retry has: its answer is an event, and the run's result stands.
    const result = JSON.stringify(out.state);
    first.resolve(() => (late.status === 'fulfilled' ? late.value : Promise.reject(late.reason)));
    await new Promise((resolve) => setImmediate(resolve));
    const settled = events.find((event) => event.type === 'effect.late_settled');
    assert.ok(settled, `${late.status}: the late answer is kept as an event`);
    assert.deepEqual([settled.detail.attempt, settled.detail.abandoned, settled.detail.effect, settled.detail.interruption, settled.detail.status], [1, true, 'read', 'deadline', late.status]);
    if (late.status === 'fulfilled') assert.deepEqual(settled.detail.value, { pages: 9 });
    assert.equal(JSON.stringify(out.state), result, 'the completed result is unchanged');
  }
  // A write cut so is unknown and never retried in process (the control).
  let writes = 0;
  await assert.rejects(runWorkflow(workflow, {}, { runEffect: async () => (++writes === 1 ? new Promise(() => {}) : { pages: 1 }) }), EffectOutcomeUnknownError);
  assert.equal(writes, 1);
});

test('a read that answers as its deadline cuts it, before the cut is read, is still a timeout its retry takes', async () => {
  const workflow = { v: 2, name: 'racing', schemas: SCHEMAS, output: { schemaId: 'Any' }, root: call('pages', 'pdf_pages', { deadline_s: 0.05, retry: { attempts: 2, on: ['timeout'], backoff_s: 0 } }) };
  // The first attempt answers in its abort handler: settled after the cut, before the interpreter looks at it.
  const answersAtCut = (signal) => new Promise((resolve) => signal.addEventListener('abort', () => resolve({ pages: 9 }), { once: true }));
  let calls = 0;
  const events = [];
  const out = await runWorkflow(workflow, {}, { runEffect: async ({ signal }) => (++calls === 1 ? answersAtCut(signal) : { pages: 1 }), effectOf: readsOnly, onEvent: (event) => events.push(event) });
  assert.equal(out.status, 'complete');
  assert.equal(calls, 2, 'the timeout was retried');
  assert.deepEqual(out.state.pages, { pages: 1 }, 'the retry answered');
  const failed = events.find((event) => event.type === 'effect.failed');
  assert.deepEqual([failed.detail.retry_class, failed.detail.retrying, failed.detail.effect], ['timeout', true, 'read']);
  // A write that answers so is a late effect, never retried in process (the control).
  let writes = 0;
  await assert.rejects(runWorkflow(workflow, {}, { runEffect: async ({ signal }) => (++writes === 1 ? answersAtCut(signal) : { pages: 1 }) }), (error) => error.name === 'EffectDeadlineExceededError');
  assert.equal(writes, 1);
});

test('a read that answers past its deadline before its deadline cut it keeps its answer: nothing cut it', async () => {
  const workflow = { v: 2, name: 'busy', schemas: SCHEMAS, output: { schemaId: 'Any' }, root: call('pages', 'pdf_pages', { deadline_s: 0.05, retry: { attempts: 2, on: ['timeout'], backoff_s: 0 } }) };
  // The event loop is busy past the deadline, so its timer has not fired when the answer is read.
  const busyPast = () => { const until = performance.now() + 120; while (performance.now() < until); return { pages: 9 }; };
  let calls = 0;
  const out = await runWorkflow(workflow, {}, { runEffect: async () => (++calls === 1 ? busyPast() : { pages: 1 }), effectOf: readsOnly });
  assert.equal(out.status, 'complete');
  assert.deepEqual([calls, out.state.pages], [1, { pages: 9 }], 'the answer stands, and nothing ran again');
  // A write that answers so is still a late effect, never retried in process (the control).
  let writes = 0;
  await assert.rejects(runWorkflow(workflow, {}, { runEffect: async () => (++writes === 1 ? busyPast() : { pages: 1 }) }), (error) => error.name === 'EffectDeadlineExceededError');
  assert.equal(writes, 1);
});

test('a collecting map collects an item whose read its deadline cut, and the other items finish', async () => {
  const workflow = {
    v: 2, name: 'each', schemas: SCHEMAS, input: { schemaId: 'In' }, output: { schemaId: 'Any' },
    root: { node: 'map', label: 'each', itemsPath: 'docs', as: 'pages', maxConcurrency: 2, onItemFailure: 'collect', failedAs: 'missed', body: call('render', 'pdf_pages', { args: { path: '{item}' }, deadline_s: 0.05 }) },
  };
  const runEffect = async ({ input }) => (input.path === 'slow.pdf' ? new Promise(() => {}) : { pages: 1 });
  const out = await runWorkflow(workflow, { docs: ['a.pdf', 'slow.pdf'] }, { runEffect, effectOf: readsOnly });
  assert.equal(out.status, 'complete');
  assert.equal(out.state.missed.length, 1);
  assert.match(JSON.stringify(out.state.missed[0]), /deadline/);
});
