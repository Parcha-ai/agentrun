// The recovery driver on a memory store with scripted adapters: what a run commits, what a later open is answered
// from, and what it refuses. Every later open of one store stands for a later process of the same run.
import { frozenEffectId, frozenStepSessionId } from '../dist/recovery/frozen-snapshot.js';
import { gatewayIntentOf } from '../dist/recovery/handoff-receipts.js';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { runWorkflow, DecisionProviderError, judgeFromProvider } from '@parcha/agentrun-dsl';
// The driver measures an effect's durable attempt clock with Date.now(), and the interpreter its deadline with
// performance.now(). A test that needs either to pass holds both clocks and moves them itself.
const holdClocks = (t) => { let now = 0; t.mock.method(performance, 'now', () => now); t.mock.timers.enable({ apis: ['Date'], now: Date.now() }); return { advance: (ms) => { now += ms; t.mock.timers.tick(ms); } }; };
import { openRecovery, withRecovery, memoryStore, openJournal, workspaceFiles, recoveryBinding, recoveryBound, bindingDigests, RecoveryError, nodeAt, frozenStepId, FROZEN_SNAPSHOT_SCHEMA } from '@parcha/agentrun-dsl/recovery';

const scratch = mkdtempSync(join(tmpdir(), 'agentrun-recovery-driver-'));
after(() => rmSync(scratch, { recursive: true, force: true }));

const KEY = 'run-1';
const INPUT = { question: 'q' };
const SCHEMAS = { Out: { type: 'object', required: ['ok'], properties: { ok: { type: 'boolean' } } }, Any: { type: 'object' } };
const code = (label, body) => ({ node: 'code', label, code: body });
const finish = code('finish', '() => ({ final: { ok: true } })');
const doc = (steps, extra = {}) => ({ v: 2, name: 'driver', schemas: SCHEMAS, output: { schemaId: 'Out', path: 'final' }, root: { node: 'chain', steps: [...steps, finish] }, ...extra });
const tool = (label, args = {}, extra = {}) => ({ node: 'call', label, via: 'tool', tool: 'paid', args, out: 'Any', as: label, deadline_s: 5, ...extra });
const shell = (label, produces) => ({ node: 'call', label, via: 'shell', command: 'render', produces, deadline_s: 5, as: label });
const step = (...indexes) => `/root${indexes.map((index) => `/steps/${index}`).join('')}`;
const effect = (path, ordinal = 0) => frozenEffectId('step', path, ordinal);
const fault = (code, message) => (error) => {
  assert.equal(error.code, code, error.message);
  if (message instanceof RegExp) assert.match(error.message, message); else if (message !== undefined) assert.equal(error.message, message);
  return true;
};

const open = (store, workflow, options = {}) => openRecovery(store, workflow, { key: KEY, ...options });
/** One process of the run: open, run the workflow under the driver, let go. `cut` names a node whose commit never
 *  lands, as in a process that dies after the node ran and before its commit. */
async function run(store, workflow, deps = {}, { cut, input = INPUT, wrap, ...options } = {}) {
  const driver = await open(store, workflow, options);
  const wrapped = withRecovery(driver, deps, wrap);
  if (cut) wrapped.recovery = { ...wrapped.recovery, commit: (node, ...rest) => node.label === cut ? Promise.reject(new Error(`cut at ${cut}`)) : driver.recovery.commit(node, ...rest) };
  try { return await runWorkflow(workflow, input, wrapped); } finally { await driver.close(); }
}
/** The journal in an operator's hands: opened under the run's binding, outside any driver. Resolves to what it held. */
async function operator(store, workflow, act = () => {}, bind) {
  const journal = await store.open(recoveryBound(workflow, bind));
  try { await act(journal); return { state: journal.state, effects: journal.effects(), notes: journal.notes(), revision: journal.revision }; }
  finally { await journal.close(); }
}
/** A store whose journal reports each write before it makes it; a report that throws is the write's failure. */
const watched = (store, report) => ({ open: async (bound) => {
  const journal = await store.open(bound);
  const watching = Object.create(journal);
  for (const write of ['save', 'note', 'admit', 'complete', 'called']) watching[write] = async (...args) => { await report(write, ...args); return journal[write](...args); };
  return watching;
} });
/** A store with no owner lock, as one whose dead owner's lock the system released: a later open takes the journal
 *  while an earlier one still holds its handle. */
const unlocked = () => {
  let record;
  const backend = { acquire: async () => async () => {}, read: async () => record && structuredClone(record), write: async (next) => { record = structuredClone(next); } };
  return { open: (bound) => openJournal(backend, bound) };
};
/** What the interpreter hands an effect adapter for the call at `path`. */
const params = (workflow, path, extra = {}) => ({ node: nodeAt(workflow, path), input: {}, produces: [], attempt: 1, idempotencyKey: 'key', signal: new AbortController().signal, executionPath: path, ...extra });

test('an effect is admitted before it is dispatched and dispatched once; a later open is answered from the journal', async () => {
  const order = []; let paid = 0;
  const store = watched(memoryStore(), (write, id) => { if (write !== 'save') order.push(`${write} ${id}`); });
  const workflow = doc([code('seed', '() => ({ n: 2 })'), tool('lookup', { n: '{n}' })]);
  const deps = { runEffect: async ({ input }) => { order.push('dispatch'); paid += 1; return { value: input.n * 21 }; } };
  const first = await run(store, workflow, deps);
  assert.deepEqual([first.status, first.state.lookup, first.output, paid], ['complete', { value: 42 }, { ok: true }, 1]);
  assert.deepEqual(order, [`admit ${effect(step(1))}`, 'dispatch', `complete ${effect(step(1))}`]);
  const journal = await operator(store, workflow);
  // The effect names the external call it makes from its admission, keyed as a continuation keys the same call, and keeps the arguments it was admitted with.
  assert.deepEqual(journal.effects, [{ id: effect(step(1)), name: 'lookup', argsHash: journal.effects[0].argsHash, status: 'completed', session: KEY, result: { value: { value: 42 }, files: {}, intent: { tool: 'paid', args: { n: 2 } } }, intent: gatewayIntentOf('paid', { n: 2 }), args: { n: 2 } }]);
  assert.deepEqual([journal.state.schema, journal.state.status, journal.state.pin.done], [FROZEN_SNAPSHOT_SCHEMA, 'running', [step(0), step(1), step(2)]]);
  const again = await run(store, workflow, deps);
  assert.deepEqual([again.status, again.output, paid, order.length], ['complete', { ok: true }, 1, 3]);
  // The effect completed and its node never committed: the next process is answered from the receipt.
  const cut = memoryStore(); await assert.rejects(run(cut, workflow, deps, { cut: 'lookup' }), /cut at lookup/);
  const held = await operator(cut, workflow);
  assert.deepEqual([held.effects[0].status, held.state.pin.done, paid], ['completed', [step(0)], 2]);
  const resumed = await run(cut, workflow, deps);
  assert.deepEqual([resumed.status, resumed.state.lookup, paid], ['complete', { value: 42 }, 2]);
});

test('a tool effect is admitted with the external call it makes, before it is dispatched; a shell effect with none', async () => {
  const cwd = mkdtempSync(join(scratch, 'intent-')); const files = workspaceFiles(cwd);
  const workflow = doc([code('seed', '() => ({ id: 7 })'), tool('lookup', { id: '{id}' }, { tool: 'registry_lookup' }), shell('render', ['out.txt'])]);
  const admitted = [];
  const store = watched(memoryStore(), (write, id, _name, _argsHash, _state, _session, intent) => { if (write === 'admit') admitted.push([id, intent]); });
  // The tool effect is cut while it runs: what the journal holds of it is its admission.
  await assert.rejects(run(store, workflow, { runEffect: async () => { throw new Error('connection reset'); } }, { files }), /connection reset/);
  assert.deepEqual(admitted, [[effect(step(1)), gatewayIntentOf('registry_lookup', { id: 7 })]]);
  let journal = await operator(store, workflow);
  assert.deepEqual(journal.effects.map(({ id, status, intent }) => [id, status, intent]), [[effect(step(1)), 'unknown', gatewayIntentOf('registry_lookup', { id: 7 })]]);
  // Through a fetch wrapper the continuation names the same call by the same key.
  assert.deepEqual(journal.effects[0].intent, gatewayIntentOf('fetch', { tool: 'registry_lookup', args: { id: 7 } }));
  assert.equal(gatewayIntentOf('fetch', { tool: 'registry_lookup', args: [7] }).tool, 'fetch', 'a fetch whose args are a list names no gateway call');
  const done = memoryStore();
  await run(done, workflow, { runEffect: async ({ node }) => { if (node.via !== 'shell') return { ok: true }; writeFileSync(join(cwd, 'out.txt'), 'bytes'); return { code: 0, stdout: '', stderr: '' }; } }, { files });
  journal = await operator(done, workflow);
  assert.deepEqual(journal.effects.map((e) => [e.id, Object.hasOwn(e, 'intent')]), [[effect(step(1)), true], [effect(step(2)), false]]);
});

test('a node that calls the gateway through a fetch wrapper is admitted with the gateway call it makes, not the wrapper', async () => {
  const workflow = doc([code('seed', '() => ({ id: 7 })'), tool('lookup', { tool: 'registry_lookup', args: { id: '{id}' } }, { tool: 'fetch' })]);
  const store = memoryStore();
  await assert.rejects(run(store, workflow, { runEffect: async () => { throw new Error('connection reset'); } }), /connection reset/);
  const journal = await operator(store, workflow);
  assert.deepEqual(journal.effects.map(({ status, intent }) => [status, intent]), [['unknown', gatewayIntentOf('registry_lookup', { id: 7 })]]);
});

test('an effect that threw is unknown: no later open dispatches it again, and an operator who completes it answers it', async () => {
  const kept = []; let calls = 0;
  const store = watched(memoryStore(), (write, id, held) => { if (write === 'called') kept.push([id, held]); });
  const workflow = doc([tool('lookup')]);
  const failing = { runEffect: async ({ call }) => { calls += 1; call({ tool: 'paid', attempt: calls }); throw new Error('connection reset'); } };
  await assert.rejects(run(store, workflow, failing), /connection reset/);
  assert.deepEqual(kept, [[effect(step(0)), [{ tool: 'paid', attempt: 1 }]]]);
  assert.deepEqual((await operator(store, workflow)).effects.map((e) => [e.id, e.status, e.result]), [[effect(step(0)), 'unknown', null]]);
  for (let later = 0; later < 2; later += 1) await assert.rejects(run(store, workflow, failing), fault('FROZEN_EFFECT_UNKNOWN', `Reconcile ${effect(step(0))} before resuming; it will not be repeated`));
  assert.equal(calls, 1);
  await operator(store, workflow, (journal) => journal.complete(effect(step(0)), { value: { found: true }, files: {} }));
  const resumed = await run(store, workflow, failing);
  assert.deepEqual([resumed.status, resumed.state.lookup, calls], ['complete', { found: true }, 1]);
});

test('the host\'s effect adapter is told the admitted effect: its journal id and arguments hash, as the journal stores them', async () => {
  const workflow = doc([code('seed', '() => ({ id: 7 })'), tool('lookup', { id: '{id}' }), tool('confirm', { id: '{id}' })]);
  const store = memoryStore(); const seen = [];
  const done = await run(store, workflow, { runEffect: async ({ effect }) => { seen.push(effect); return { found: true }; } });
  assert.equal(done.status, 'complete');
  const journal = await operator(store, workflow);
  assert.deepEqual(seen, journal.effects.map(({ id, argsHash }) => ({ id, argsHash })));
  assert.deepEqual(seen.map(({ id }) => id), [effect(step(1)), effect(step(2))]);
  assert.notEqual(seen[0].argsHash, seen[1].argsHash);
});

test('a host that keeps a cut call\'s answer under the admitted effect settles it with journal.complete, and the run resumes with no second dispatch', async () => {
  const workflow = doc([tool('lookup', { id: 7 })]);
  const store = memoryStore(); const answers = new Map(); let calls = 0;
  // The provider answers, and the process dies before the driver hears it: the host kept the answer, the journal did not.
  const cut = { runEffect: async ({ effect: admitted }) => { calls += 1; answers.set(`${admitted.id} ${admitted.argsHash}`, { found: 'kept' }); throw new Error('the process died'); } };
  await assert.rejects(run(store, workflow, cut), /the process died/);
  await assert.rejects(run(store, workflow, cut), fault('FROZEN_EFFECT_UNKNOWN', `Reconcile ${effect(step(0))} before resuming; it will not be repeated`));
  // The host reconciles each unknown effect from what it kept under that effect's id and arguments hash.
  await operator(store, workflow, async (journal) => {
    for (const unknown of journal.effects().filter((e) => e.status === 'unknown')) {
      const kept = answers.get(`${unknown.id} ${unknown.argsHash}`);
      assert.ok(kept, `an answer is kept under ${unknown.id}`);
      await journal.complete(unknown.id, { value: kept, files: {} });
    }
  });
  const resumed = await run(store, workflow, cut);
  assert.deepEqual([resumed.status, resumed.state.lookup, calls], ['complete', { found: 'kept' }, 1]);
});

test('a process that dies inside an effect leaves it unknown, and one that lost the run commits nothing more', async () => {
  const store = unlocked(); const workflow = doc([tool('lookup')]); let calls = 0, answer;
  const first = await open(store, workflow);
  const dying = runWorkflow(workflow, INPUT, withRecovery(first, { runEffect: () => { calls += 1; return new Promise((resolve) => { answer = resolve; }); } }));
  while (!answer) await new Promise((resolve) => setImmediate(resolve));
  // The next process finds the admission and no receipt: it refuses, and sends nothing.
  await assert.rejects(run(store, workflow, { runEffect: async () => { calls += 1; return {}; } }), fault('FROZEN_EFFECT_UNKNOWN', `Reconcile ${effect(step(0))} before resuming; it will not be repeated`));
  // The first process was only slow: its answer arrives after it lost the run, and its commit is refused.
  answer({ late: true });
  await assert.rejects(dying, fault('RECEIPTS_FAILURE', 'Run owner generation is not acquired'));
  assert.deepEqual([first.signal.aborted, calls, (await operator(store, workflow)).effects.map((e) => [e.status, e.result])], [true, 1, [['unknown', null]]]);
  await first.close();
});

test('an effect resumes with the arguments it was admitted with, and a run with the input it started from', async () => {
  const workflow = doc([tool('lookup')]);
  const store = memoryStore(); let driver = await open(store, workflow);
  await assert.rejects(driver.wrapEffect(async () => { throw new Error('lost'); })(params(workflow, step(0), { input: { q: 1 } })), /lost/);
  await driver.close();
  let dispatched = 0;
  for (const changed of [{ input: { q: 2 } }, { input: { q: 1 }, idempotencyKey: 'other' }, { input: { q: 1 }, node: { ...nodeAt(workflow, step(0)), tool: 'other' } }]) {
    driver = await open(store, workflow);
    await assert.rejects(driver.wrapEffect(async () => { dispatched += 1; })(params(workflow, step(0), changed)), fault('FROZEN_INPUT_CHANGED', 'Recovered effect arguments changed'));
    await driver.close();
  }
  assert.deepEqual([dispatched, (await operator(store, workflow)).effects.map((e) => [e.id, e.status])], [0, [[effect(step(0)), 'unknown']]]);
  // An ask is counted even when it is refused: the next ask at the same path in the same open is the path's next effect.
  driver = await open(store, workflow);
  await assert.rejects(driver.wrapEffect(async () => { dispatched += 1; })(params(workflow, step(0), { input: { q: 1 } })), fault('FROZEN_EFFECT_UNKNOWN'));
  assert.deepEqual(await driver.wrapEffect(async () => { dispatched += 1; return { second: true }; })(params(workflow, step(0), { input: { q: 1 } })), { second: true });
  await driver.close();
  assert.deepEqual([dispatched, (await operator(store, workflow)).effects.map((e) => [e.id, e.status])], [1, [[effect(step(0)), 'unknown'], [effect(step(0), 1), 'completed']]]);
  const started = memoryStore(); const deps = { runEffect: async () => { dispatched += 1; return {}; } };
  await run(started, workflow, deps);
  await assert.rejects(run(started, workflow, deps, { input: { question: 'another' } }), fault('FROZEN_INPUT_CHANGED', `Materialized workflow input changed: ${step(0)}`));
  assert.equal(dispatched, 2);
});

// A host whose effect adapter cannot know whether the outside call happened says so one way: it throws a RecoveryError
// with code FROZEN_EFFECT_UNKNOWN, its cause what it observed (or the interpreter's own EffectOutcomeUnknownError). A
// value the adapter returns is the effect's result, whatever fields it has: a tool that answers { outcome: 'unknown' }
// (an inconclusive classifier, say) completes like any other.
for (const [place, returned] of Object.entries({
  outcome: { outcome: 'unknown', request: 'request-17' }, effect_status: { effect_status: 'unknown' },
  'details.outcome': { details: { outcome: 'unknown', request: 'request-17' }, message: 'Submitted' }, 'details.effect_status': { details: { effect_status: 'unknown' } },
})) {
  test(`a returned value whose ${place} is unknown is the effect's result: the call completes with it`, async () => {
    const store = memoryStore(); const workflow = doc([tool('submit-order')]); let calls = 0;
    const deps = { runEffect: async () => { calls += 1; return returned; } };
    const done = await run(store, workflow, deps);
    assert.deepEqual([done.status, done.state['submit-order'], calls], ['complete', returned, 1]);
    const journal = await operator(store, workflow);
    assert.deepEqual([journal.effects[0].status, journal.state.unknownResponses ?? {}], ['completed', {}]);
  });
}

test('a host that cannot know the outcome throws FROZEN_EFFECT_UNKNOWN: what it observed is kept, and the effect is refused until the host reconciles it', async () => {
  const store = memoryStore(); const workflow = doc([tool('submit-order')]); let calls = 0;
  const observed = { message: 'Submitted', request: 'request-17' };
  const deps = { runEffect: async () => { calls += 1; throw new RecoveryError('submit-order: the order service did not say whether it took the order', 'FROZEN_EFFECT_UNKNOWN', { cause: observed }); } };
  await assert.rejects(run(store, workflow, deps), fault('FROZEN_EFFECT_UNKNOWN', `Reconcile ${effect(step(0))}: the host reported an unknown outcome`));
  const journal = await operator(store, workflow);
  assert.deepEqual([journal.state.unknownResponses[effect(step(0))], journal.effects[0].status, journal.effects[0].result, journal.state.pin.done], [observed, 'unknown', null, []]);
  await assert.rejects(run(store, workflow, deps), fault('FROZEN_EFFECT_UNKNOWN', `Reconcile ${effect(step(0))} before resuming; it will not be repeated`));
  await operator(store, workflow, (held) => held.complete(effect(step(0)), { value: { confirmed: true }, files: {} }));
  const resumed = await run(store, workflow, deps);
  assert.deepEqual([resumed.state['submit-order'], calls], [{ confirmed: true }, 1]);
  assert.deepEqual((await operator(store, workflow)).state.unknownResponses[effect(step(0))], observed);
});

test("an effect's own deadline is its only clock: it cuts the adapter and leaves the effect unknown, and no time before it counts", { timeout: 10000 }, async (t) => {
  holdClocks(t);
  const workflow = doc([tool('slow', {}, { deadline_s: 0.05 })]);
  let calls = 0, cut = 0;
  const hanging = { runEffect: ({ signal }) => { calls += 1; return new Promise((_, reject) => signal.addEventListener('abort', () => { cut += 1; reject(signal.reason); }, { once: true })); } };
  const store = memoryStore(); await assert.rejects(run(store, workflow, hanging));
  assert.deepEqual([calls, cut, (await operator(store, workflow)).effects.map((e) => e.status)], [1, 1, ['unknown']]);
  // A clock that ran out before the dispatch refuses the effect unsent.
  const expired = memoryStore(); await (await open(expired, workflow)).close();
  await operator(expired, workflow, (journal) => journal.save({ ...journal.state, clocks: { [`attempt:${effect(step(0))}`]: Date.now() - 1 } }));
  await assert.rejects(run(expired, workflow, hanging), fault('FROZEN_EFFECT_DEADLINE', 'Effect exceeded its own deadline'));
  assert.deepEqual([calls, (await operator(expired, workflow)).effects], [1, []]);
  // A run that started long ago still dispatches: the run has no clock of its own.
  const old = memoryStore(); await (await open(old, workflow)).close();
  await operator(old, workflow, (journal) => journal.save({ ...journal.state, startedAt: 1 }));
  const late = await run(old, workflow, { runEffect: async () => ({ fast: true }) });
  assert.deepEqual([late.status, late.state.slow], ['complete', { fast: true }]);
});

test('each call is its own effect by execution path: the same arguments at two paths, and each item of a map', async () => {
  const workflow = doc([tool('first', { q: 'same' }), tool('second', { q: 'same' }), code('seed', "() => ({ items: ['a', 'b'] })"),
    { node: 'map', label: 'each', itemsPath: 'items', as: 'hits', maxConcurrency: 1, body: tool('per-item', { q: 'same' }) }]);
  const store = memoryStore(); let calls = 0;
  const deps = { runEffect: async () => ({ n: calls += 1 }) };
  assert.equal((await run(store, workflow, deps)).status, 'complete');
  const paths = [step(0), step(1), `${step(3)}/items/0/body`, `${step(3)}/items/1/body`];
  assert.deepEqual((await operator(store, workflow)).effects.map((e) => [e.id, e.status, e.session, e.result.value]), paths.map((path, index) => [effect(path), 'completed', KEY, { n: index + 1 }]));
  assert.deepEqual(paths.map((path) => effect(path)), paths.map((path) => `step:${path}#call:0`));
  assert.equal((await run(store, workflow, deps)).status, 'complete');
  assert.equal(calls, 4);
});

test('declared files are hashed when they commit and verified at every later open', async () => {
  const cwd = mkdtempSync(join(scratch, 'files-')); const files = workspaceFiles(cwd); const file = join(cwd, 'out.txt');
  const sha = (text) => createHash('sha256').update(text).digest('hex');
  const workflow = { v: 2, name: 'files', schemas: { Artifact: { type: 'object' } }, output: { schemaId: 'Artifact', path: 'artifact' },
    root: { node: 'chain', steps: [shell('render', ['out.txt']), { node: 'artifact', label: 'deliver', type: 'text', path: 'out.txt' }] } };
  let calls = 0;
  const deps = { runEffect: async () => { calls += 1; writeFileSync(file, 'first bytes'); return { code: 0, stdout: '', stderr: '' }; } };
  await assert.rejects(run(memoryStore(), workflow, { runEffect: async () => ({ code: 0, stdout: '', stderr: '' }) }, { files }),
    fault('FROZEN_ARTIFACT_INVALID', 'Recovery artifact is missing from the workspace: out.txt'));
  const store = memoryStore(); const first = await run(store, workflow, deps, { files });
  assert.deepEqual([first.status, first.output], ['complete', { path: 'out.txt', filename: 'out.txt', type: 'text' }]);
  const journal = await operator(store, workflow);
  assert.deepEqual([journal.state.files, journal.effects[0].result.files, journal.state.pin.done], [{ 'out.txt': sha('first bytes') }, { 'out.txt': sha('first bytes') }, [step(0), step(1)]]);
  writeFileSync(file, 'other bytes');
  await assert.rejects(run(store, workflow, deps, { files }), fault('FROZEN_ARTIFACT_INVALID', 'Committed artifact bytes changed; effect will not be repeated'));
  rmSync(file);
  await assert.rejects(run(store, workflow, deps, { files }), fault('FROZEN_ARTIFACT_INVALID', 'Recovery artifact is missing from the workspace: out.txt'));
  assert.equal(calls, 1);
  // A receipt answers its effect only while the files it names hold the bytes it hashed.
  const cut = memoryStore(); await assert.rejects(run(cut, workflow, deps, { files, cut: 'render' }), /cut at render/);
  writeFileSync(file, 'other bytes');
  await assert.rejects(run(cut, workflow, deps, { files }), fault('FROZEN_ARTIFACT_INVALID', 'Committed artifact bytes changed; effect will not be repeated'));
  writeFileSync(file, 'first bytes');
  assert.deepEqual([(await run(cut, workflow, deps, { files })).status, calls], ['complete', 2]);
  writeFileSync(join(scratch, 'outside.txt'), 'outside');
  assert.throws(() => files.hashes(['../outside.txt']), fault('FROZEN_ARTIFACT_INVALID', 'Recovery artifact escaped workspace'));
  assert.deepEqual([files.same('./out.txt', 'out.txt'), files.same('out.txt', 'other.txt')], [true, false]);
});

test('a workflow that declares a file the host owns, or one label on two nodes, opens with the refusal the host escalates', async () => {
  const reservedOutputs = ['report.md', 'structured_output.json']; const files = workspaceFiles(scratch);
  const refusalOf = async (workflow, options) => { const driver = await open(memoryStore(), workflow, options); await driver.close(); return driver.preStepRefusal; };
  for (const written of ['report.md', './report.md', 'structured_output.json']) {
    assert.deepEqual(await refusalOf(doc([shell('render', [written])]), { reservedOutputs, files }), { code: 'RUN_CONTROL_UNSUPPORTED', kind: 'host_owned_output', label: 'workflow',
      message: `Recovered artifacts must not overwrite report.md or structured_output.json; the host owns those files, and the pin writes ${written}` });
  }
  assert.equal((await refusalOf(doc([shell('render', ['report.md'])]), { reservedOutputs: ['report.md'], files })).message, 'Recovered artifacts must not overwrite report.md; the host owns those files, and the pin writes report.md');
  assert.equal(await refusalOf(doc([shell('render', ['report.md'])]), { files }), null);
  assert.equal(await refusalOf(doc([shell('render', ['notes.md'])]), { reservedOutputs, files }), null);
  // A name that only the run's state completes is refused when the effect is asked for, before any admission.
  const templated = doc([shell('render', ['{name}'])]);
  const store = memoryStore(); const driver = await open(store, templated, { reservedOutputs, files });
  let dispatched = 0;
  assert.equal(driver.preStepRefusal, null);
  await assert.rejects(driver.wrapEffect(async () => { dispatched += 1; })(params(templated, step(0), { produces: ['report.md'] })), fault('RUN_CONTROL_UNSUPPORTED', 'Effect declares a host-owned output path'));
  await driver.close();
  assert.deepEqual([dispatched, (await operator(store, templated)).effects], [0, []]);
  const duplicate = (label) => ({ code: 'RUN_CONTROL_UNSUPPORTED', kind: 'duplicate_label', label, message: `Frozen workflow recovery requires unique labels; "${label}" names two nodes` });
  const child = (steps) => ({ node: 'workflow', label: 'child', workflow: doc(steps, { name: 'child', input: { schemaId: 'Any' } }), input: {}, out: 'Out', as: 'childOut' });
  const seed = code('seed', '() => ({ n: 1 })');
  assert.deepEqual(await refusalOf(doc([seed, seed])), duplicate('seed'));
  assert.deepEqual(await refusalOf(doc([seed, shell('seed', ['report.md'])]), { reservedOutputs, files }), duplicate('seed'));
  assert.equal(await refusalOf(doc([seed, child([seed])])), null);
  assert.deepEqual(await refusalOf(doc([seed, child([seed, seed])])), duplicate('child/seed'));
  assert.deepEqual(await refusalOf(doc([code('child/seed', '() => ({})'), child([seed])])), duplicate('child/seed'));
});

const routed = doc([code('seed', "() => ({ text: 'hello' })"), { node: 'route', label: 'triage', state: { text: '{text}' }, instructions: 'Which desk takes this?', unsure: { branch: 'calm', gte: 0.8 }, as: 'desk',
  branches: { calm: { criteria: 'a routine request', body: code('calm-step', "() => ({ went: 'calm' })") }, angry: { criteria: 'an escalating complaint', body: code('angry-step', "() => ({ went: 'angry' })") } } }]);
const choice = (chosen, confidence, cost_usd = 0.002) => ({ cost_usd, request_sha256: 'request-1',
  answers: { branch: { type: 'choice', choice: chosen, confidence, probabilities: { calm: chosen === 'calm' ? confidence : 1 - confidence, angry: chosen === 'angry' ? confidence : 1 - confidence } } } });

test("a route's answer is committed as its decision before its branch runs, and a later open follows it without asking", async () => {
  const store = memoryStore(); let asked = 0;
  const judge = (answer) => ({ runJudge: async () => { asked += 1; return answer; } });
  await assert.rejects(run(store, routed, judge(choice('angry', 0.95)), { cut: 'angry-step' }), /cut at angry-step/);
  const driver = await open(store, routed);
  assert.deepEqual(driver.routeDecision(step(1)), { label: 'triage', branch: 'angry', choice: 'angry', unsure: false, request_sha256: 'request-1', result: choice('angry', 0.95), receipts: null });
  await driver.close();
  const resumed = await run(store, routed, judge(choice('calm', 0.99)));
  assert.deepEqual([resumed.status, resumed.state.went, resumed.state.desk, asked], ['complete', 'angry', { branch: 'angry', taken: 'angry', unsure: false }, 1]);
  const journal = await operator(store, routed);
  assert.deepEqual([journal.state.questionSpendUsd, journal.state.pin.routes], [0.002, {}]);
  // An answer below the route's confidence floor decides for the unsure branch and keeps the choice it made.
  const unsure = memoryStore();
  await assert.rejects(run(unsure, routed, judge(choice('angry', 0.5)), { cut: 'calm-step' }), /cut at calm-step/);
  const decided = (await operator(unsure, routed)).state.pin.routes[step(1)];
  assert.deepEqual([decided.branch, decided.choice, decided.unsure], ['calm', 'angry', true]);
  assert.deepEqual([(await run(unsure, routed, judge(choice('angry', 0.99)))).state.went, asked], ['calm', 2]);
  // An answer the interpreter would refuse is spent at its price and is never a decision: the next process asks again.
  const invalid = memoryStore(); await assert.rejects(run(invalid, routed, judge(choice('nowhere', 0.9, 0.004))));
  const spent = await operator(invalid, routed);
  assert.deepEqual([spent.state.questionSpendUsd, spent.state.pin.routes, asked], [0.004, {}, 3]);
  assert.deepEqual([(await run(invalid, routed, judge(choice('calm', 0.9, 0.001)))).state.went, asked], ['calm', 4]);
  assert.equal((await operator(invalid, routed)).state.questionSpendUsd, 0.005);
});

test("a refused route's decision takes its unsure branch with no choice of its own, a later open follows it, and a mislabelled one is refused", async () => {
  const refused = { cost_usd: 0.001, request_sha256: 'request-2', answers: { branch: { type: 'refusal' } } };
  const store = memoryStore();
  await assert.rejects(run(store, routed, { runJudge: async () => refused }, { cut: 'calm-step' }), /cut at calm-step/);
  const decided = (await operator(store, routed)).state.pin.routes[step(1)];
  assert.deepEqual([decided.branch, decided.choice, decided.unsure, decided.refused], ['calm', null, true, true]);
  const resumed = await run(store, routed, { runJudge: async () => { throw new Error('the route was asked again'); } });
  assert.deepEqual([resumed.status, resumed.state.went], ['complete', 'calm']);
  // A refused route's record with "" for its branch or its choice is the mislabel: the checkpoint is refused at open.
  for (const mislabel of [{ choice: '' }, { branch: '' }]) {
    const planted = memoryStore();
    await assert.rejects(run(planted, routed, { runJudge: async () => refused }, { cut: 'calm-step' }), /cut at calm-step/);
    await operator(planted, routed, async (journal) => {
      const state = structuredClone(journal.state);
      Object.assign(state.pin.routes[step(1)], mislabel);
      await journal.save(state);
    });
    await assert.rejects(open(planted, routed), fault('FROZEN_CHECKPOINT_INVALID', /Invalid frozen recovery checkpoint/));
  }
});

test('a refused route with no unsure branch escalates, and records no decision: it took no branch', async () => {
  const sure = doc([code('seed', "() => ({ text: 'hello' })"), { node: 'route', label: 'triage', state: { text: '{text}' }, instructions: 'Which desk takes this?', as: 'desk',
    branches: { calm: { criteria: 'a routine request', body: code('calm-step', "() => ({ went: 'calm' })") }, angry: { criteria: 'an escalating complaint', body: code('angry-step', "() => ({ went: 'angry' })") } } }]);
  const store = memoryStore();
  const result = await run(store, sure, { runJudge: async () => ({ cost_usd: 0.001, answers: { branch: { type: 'refusal' } } }) });
  assert.deepEqual([result.status, result.escalation.kind], ['escalated', 'decision_refused']);
  const journal = await operator(store, sure);
  assert.deepEqual([journal.state.pin.routes, journal.state.questionSpendUsd], [{}, 0.001]);
});

test('under recovery, a decision whose outcome was lost after sending is in the run\'s spend: at the provider\'s estimate, or unpriced', async () => {
  const judged = doc([{ node: 'judge', label: 'check', state: { text: 'x' }, out: 'Flag', as: 'flag' }], { schemas: { ...SCHEMAS, Flag: { type: 'object', required: ['legit'], properties: { legit: { type: 'boolean', description: 'Is it legitimate?' } } } } });
  const lost = (costUsd) => async () => { throw new DecisionProviderError('outcome_unknown', 'Parallel answered HTTP 503 after the request was sent.', { status: 503, attempts: 1, costUsd, costBasis: costUsd === null ? 'unknown' : 'estimate' }); };
  const priced = memoryStore();
  const result = await run(priced, judged, { runJudge: lost(0.001) });
  assert.deepEqual([result.status, result.escalation.kind], ['escalated', 'decision_interrupted']);
  const spent = await operator(priced, judged);
  assert.deepEqual([spent.state.questionSpendUsd, spent.state.unpricedQuestionCount], [0.001, undefined]);
  const unknown = memoryStore();
  await run(unknown, judged, { runJudge: lost(null) });
  const incomplete = await operator(unknown, judged);
  assert.deepEqual([incomplete.state.questionSpendUsd, incomplete.state.unpricedQuestionCount], [undefined, 1], 'an unknown cost makes the spend read incomplete, never $0');
});

test('a decision whose outcome was lost after sending is never asked again by the next process: it was interrupted, not failed', async () => {
  const judged = doc([{ node: 'judge', label: 'check', state: { text: 'x' }, out: 'Flag', as: 'flag' }], { schemas: { ...SCHEMAS, Flag: { type: 'object', required: ['legit'], properties: { legit: { type: 'boolean', description: 'Is it legitimate?' } } } } });
  const store = memoryStore();
  let asked = 0;
  const judge = { runJudge: async () => { asked += 1; if (asked === 1) throw new DecisionProviderError('outcome_unknown', 'Parallel answered HTTP 503 after the request was sent.', { status: 503, attempts: 1, costUsd: 0.001, costBasis: 'estimate' }); return { answers: { legit: { type: 'noul', noul: 0.9 } } }; } };
  const first = await run(store, judged, judge);
  assert.deepEqual([first.status, first.escalation.kind], ['escalated', 'decision_interrupted']);
  const second = await run(store, judged, judge);
  assert.equal(asked, 1, 'a request that may have been answered and billed is not asked, and paid for, a second time');
  assert.deepEqual([second.status, second.escalation.kind], ['escalated', 'decision_interrupted']);
  assert.equal((await operator(store, judged)).state.questionSpendUsd, 0.001, 'booked once');
});

test('a decision that failed before it was sent is asked again by the next process, and nothing is booked for it: it failed, not interrupted', async () => {
  const judged = doc([{ node: 'judge', label: 'check', state: { text: 'x' }, out: 'Flag', as: 'flag' }], { schemas: { ...SCHEMAS, Flag: { type: 'object', required: ['legit'], properties: { legit: { type: 'boolean', description: 'Is it legitimate?' } } } } });
  const store = memoryStore();
  let asked = 0;
  const judge = { runJudge: async () => { asked += 1; if (asked === 1) throw new DecisionProviderError('rate_limited', 'Parallel answered HTTP 429 without Retry-After.', { status: 429, attempts: 1 }); return { cost_usd: 0.001, answers: { legit: { type: 'noul', noul: 0.9 } } }; } };
  await assert.rejects(run(store, judged, judge), (error) => error instanceof DecisionProviderError && error.code === 'rate_limited');
  const first = await operator(store, judged);
  assert.deepEqual([first.state.questionSpendUsd, first.state.unpricedQuestionCount], [undefined, undefined], 'a request refused before it was sent costs nothing');
  const second = await run(store, judged, judge);
  assert.deepEqual([asked, second.status], [2, 'complete'], 'the next process asks it again');
  assert.equal((await operator(store, judged)).state.questionSpendUsd, 0.001, 'only the answered ask is booked');
});

test('under recovery, an answer the seam rejects is in the run\'s spend at the provider\'s cost, or as an unpriced request, and the decision failed: the next process asks again', async () => {
  const judged = doc([{ node: 'judge', label: 'check', state: { text: 'x' }, out: 'Flag', as: 'flag' }], { schemas: { ...SCHEMAS, Flag: { type: 'object', required: ['legit'], properties: { legit: { type: 'boolean', description: 'Is it legitimate?' } } } } });
  const capabilities = { types: ['noul', 'choice', 'score'], inputs: ['text', 'json'], evidence: 'none', probability: 'model', grounding: false, replay: 'never', maxQuestions: null, maxStateBytes: null };
  for (const [cost_usd, spend, unpriced] of [[0.004, 0.004, undefined], [null, undefined, 1]]) {
    const store = memoryStore();
    let asked = 0;
    const provider = { id: 'test', needs: [], capabilities, decide: async () => {
      asked += 1;
      return { answers: { legit: { type: 'noul', noul: asked === 1 ? 1.7 : 0.9 } }, model: null, usage: null, evidence: [], cost_usd, cost_basis: cost_usd === null ? 'unknown' : 'estimate', provider_request_id: null };
    } };
    const judge = { runJudge: judgeFromProvider(provider) };
    await assert.rejects(run(store, judged, judge), (error) => error instanceof DecisionProviderError && error.code === 'invalid_response');
    const first = await operator(store, judged);
    assert.deepEqual([first.state.questionSpendUsd, first.state.unpricedQuestionCount], [spend, unpriced], 'the rejected answer was paid for: booked at its cost, or counted unpriced, never $0');
    const second = await run(store, judged, judge);
    assert.deepEqual([asked, second.status], [2, 'complete'], 'it failed, so the next process asks again');
  }
});

test('under recovery, a provider\'s own malformed-response error is booked: at the cost it carries, or as an unpriced request', async () => {
  const judged = doc([{ node: 'judge', label: 'check', state: { text: 'x' }, out: 'Flag', as: 'flag' }], { schemas: { ...SCHEMAS, Flag: { type: 'object', required: ['legit'], properties: { legit: { type: 'boolean', description: 'Is it legitimate?' } } } } });
  for (const [details, spend, unpriced] of [[{ costUsd: 0.001, costBasis: 'estimate' }, 0.001, undefined], [{}, undefined, 1]]) {
    const store = memoryStore();
    await assert.rejects(run(store, judged, { runJudge: async () => { throw new DecisionProviderError('invalid_response', 'Parallel returned a body that is not JSON.', { attempts: 1, ...details }); } }));
    const journal = await operator(store, judged);
    assert.deepEqual([journal.state.questionSpendUsd, journal.state.unpricedQuestionCount], [spend, unpriced]);
  }
});

test('a route is decided once, only a route is decided, and its receipts are carried until the host has written them', async () => {
  const store = memoryStore(); const receipts = { invocation: 'question:triage:0@1', request_bytes: 120, latency_ms: 30 };
  let driver = await open(store, routed);
  driver.recordQuestionSpend(0.002, { executionPath: step(1), label: 'triage', result: choice('angry', 0.95), receipts });
  assert.throws(() => driver.recordQuestionSpend(0.002, { executionPath: step(1), label: 'triage', result: choice('calm', 0.95), receipts }), fault('FROZEN_PATH_INVALID', /A route is decided once/));
  assert.throws(() => driver.recordQuestionSpend(null, { executionPath: step(0), label: 'seed', result: choice('calm', 0.95), receipts }), fault('FROZEN_PATH_INVALID', /Only a route's answer is a decision/));
  for (const unpriced of [null, Number.NaN, -1]) driver.recordQuestionSpend(unpriced);
  await driver.close(); driver = await open(store, routed);
  assert.deepEqual([driver.routeDecision(step(1)).receipts, driver.routeDecision(step(0))], [receipts, undefined]);
  driver.routeReceipted(step(1));
  driver.routeReceipted(step(0));
  await driver.charge(0.5);
  await driver.close(); const journal = await operator(store, routed);
  assert.deepEqual([journal.state.pin.routes[step(1)].receipts, journal.state.pin.routes[step(1)].branch, journal.state.questionSpendUsd], [null, 'angry', 0.502]);
});

test('an unpriced question answer is counted, not dropped: the run reads incomplete, a mixed run keeps its priced sum beside the count, and a resume that skips the finished unpriced question still reports it', async () => {
  // A single unpriced answer. Its cost is unknown, so it is not in questionSpendUsd (which stays undefined,
  // never a bare 0) and the run says one question went unpriced: an unknown cost is never zero.
  const one = memoryStore(); let driver = await open(one, routed);
  driver.recordQuestionSpend(null);
  await driver.close();
  assert.deepEqual([(await operator(one, routed)).state.questionSpendUsd, (await operator(one, routed)).state.unpricedQuestionCount], [undefined, 1]);

  // Mixed: one priced answer and one unpriced. The priced sum is kept and the count stands beside it, so the
  // reader has the known spend and the warning that it is incomplete, not a total that swallows the unknown.
  const mixed = memoryStore(); driver = await open(mixed, routed);
  driver.recordQuestionSpend(0.003);
  driver.recordQuestionSpend(null);
  await driver.close();
  assert.deepEqual([(await operator(mixed, routed)).state.questionSpendUsd, (await operator(mixed, routed)).state.unpricedQuestionCount], [0.003, 1]);
  // Every shape of "no price" counts: null, a non-finite number, a negative number.
  const shapes = memoryStore(); driver = await open(shapes, routed);
  for (const unpriced of [null, Number.NaN, Number.POSITIVE_INFINITY, -1]) driver.recordQuestionSpend(unpriced);
  await driver.close();
  assert.deepEqual([(await operator(shapes, routed)).state.questionSpendUsd, (await operator(shapes, routed)).state.unpricedQuestionCount], [undefined, 4]);

  // A refused call leaves the count alone: the route's checks run before any state is touched, so a route
  // already decided throws without bumping the count. It is counted only by the valid unpriced calls that
  // follow, never by the refusal itself. This catches the count increase moving ahead of the route checks.
  const refused = memoryStore(); driver = await open(refused, routed);
  driver.recordQuestionSpend(0.002, { executionPath: step(1), label: 'triage', result: choice('angry', 0.95), receipts: null });
  assert.throws(() => driver.recordQuestionSpend(null, { executionPath: step(1), label: 'triage', result: choice('calm', 0.95), receipts: null }), fault('FROZEN_PATH_INVALID', /A route is decided once/));
  for (const unpriced of [null, Number.NaN, -1]) driver.recordQuestionSpend(unpriced);
  await driver.close();
  assert.deepEqual([(await operator(refused, routed)).state.questionSpendUsd, (await operator(refused, routed)).state.unpricedQuestionCount], [0.002, 3]);

  // End to end through with-recovery: a judge answer that comes back with no cost (cost_usd null) is recorded
  // unpriced and resumed past. The route's answer is its decision, committed before its branch runs; a later
  // process follows the decision without asking again, and the finished-but-unpriced question is still counted.
  const resume = memoryStore(); let asked = 0;
  const judge = (answer) => ({ runJudge: async () => { asked += 1; return answer; } });
  await assert.rejects(run(resume, routed, judge(choice('angry', 0.95, null)), { cut: 'angry-step' }), /cut at angry-step/);
  assert.equal((await operator(resume, routed)).state.unpricedQuestionCount, 1);
  const resumed = await run(resume, routed, judge(choice('calm', 0.99, null)));
  assert.deepEqual([resumed.status, resumed.state.went, asked], ['complete', 'angry', 1]);
  const after = await operator(resume, routed);
  assert.deepEqual([after.state.questionSpendUsd, after.state.unpricedQuestionCount], [undefined, 1]);

  // A checkpoint written with only priced spend carries no count. A later process opens it (no count reads as
  // none so far), takes an unpriced answer, and the count starts from there: a resume never loses the mark.
  const prior = memoryStore(); driver = await open(prior, routed);
  driver.recordQuestionSpend(0.002);
  await driver.close();
  assert.equal((await operator(prior, routed)).state.unpricedQuestionCount, undefined);
  driver = await open(prior, routed);
  driver.recordQuestionSpend(null);
  await driver.close();
  assert.deepEqual([(await operator(prior, routed)).state.questionSpendUsd, (await operator(prior, routed)).state.unpricedQuestionCount], [0.002, 1]);
});

test('unpricedQuestionCount is validated as a non-negative integer: a negative or fractional count is refused at open, a whole count and no count open', async () => {
  // Seed a valid checkpoint, then write a tampered count into it and reopen: the validator must refuse a count
  // the driver could not have produced (negative, or fractional), not merely a non-finite one.
  const seeded = async (count) => {
    const store = memoryStore();
    await (await open(store, routed)).close();
    await operator(store, routed, (journal) => journal.save({ ...journal.state, unpricedQuestionCount: count }));
    return store;
  };
  for (const bad of [-1, 1.5]) {
    await assert.rejects(open(await seeded(bad), routed), fault('FROZEN_CHECKPOINT_INVALID', 'Invalid frozen recovery checkpoint'));
  }
  // A whole non-negative count opens and reads back as it was written.
  const whole = await seeded(2);
  await (await open(whole, routed)).close();
  assert.equal((await operator(whole, routed)).state.unpricedQuestionCount, 2);
  // A checkpoint with no count opens: the field is optional.
  const none = memoryStore();
  await (await open(none, routed)).close();
  await (await open(none, routed)).close();
  assert.equal((await operator(none, routed)).state.unpricedQuestionCount, undefined);
});

test('an LLM step is admitted before it runs and handed to the runner as its attempt; a failed attempt is followed at once by the second, and a step that spent both is refused', async () => {
  const order = [];
  const store = watched(memoryStore(), (write, state) => { const status = write === 'save' ? state?.pin?.steps?.[step(0)]?.status : undefined; if (status && order.at(-1) !== `saved ${status}`) order.push(`saved ${status}`); });
  const workflow = doc([{ node: 'extract', label: 'read', instructions: 'Read it.', out: 'Any', as: 'record' }, code('after', '() => ({ n: 1 })')]);
  const session = (attempt) => frozenStepSessionId(KEY, 'read', 'step', step(0), attempt);
  const options = { closeStepSession: async (id) => { order.push(`close ${id}`); } };
  const attempts = [];
  const failing = { runNode: async ({ step: attempt }) => { attempts.push(attempt); order.push(`ran ${attempt.attempt}`); throw new Error('the model said nothing'); } };
  await assert.rejects(run(store, workflow, failing, options), /the model said nothing/);
  assert.deepEqual(attempts, [{ sessionId: session(0), attempt: 0, earlierSessionIds: [] }, { sessionId: session(1), attempt: 1, earlierSessionIds: [session(0)] }]);
  assert.deepEqual(order, ['saved running', 'ran 0', `close ${session(0)}`, 'saved closed', 'saved running', 'ran 1', `close ${session(1)}`, 'saved failed']);
  assert.deepEqual((await operator(store, workflow)).state.pin.steps, { [step(0)]: { label: 'read', attempt: 1, attemptsAllowed: 2, status: 'failed' } });
  let driver = await open(store, workflow, options);
  assert.deepEqual([driver.stepAdmitted(step(0)), driver.stepId(step(0)), driver.stepId(step(1))], [true, frozenStepId('step', step(0)), null]);
  assert.throws(() => driver.stepSession(step(1), 'after', { attemptsAllowed: 2 }), fault('FROZEN_PATH_INVALID', /Only an LLM step has a session/));
  await driver.close();
  await assert.rejects(run(store, workflow, failing, options), /^Error: read failed after 2 attempts$/);
  assert.equal(attempts.length, 2);
  // A failure the runner marked final gets no second attempt.
  const bounded = memoryStore(); let ran = 0;
  await assert.rejects(run(bounded, workflow, { runNode: async () => { ran += 1; throw Object.assign(new Error('out of turns'), { final: true }); } }), /out of turns/);
  assert.deepEqual([ran, (await operator(bounded, workflow)).state.pin.steps[step(0)]], [1, { label: 'read', attempt: 0, attemptsAllowed: 2, status: 'failed' }]);
  await assert.rejects(run(bounded, workflow, failing), /^Error: read failed after 2 attempts$/);
  assert.equal(attempts.length, 2);
  // A step that submits is recorded as submitted, and a later open never runs it again.
  const submitting = memoryStore(); let submitted = 0;
  const deps = { runNode: async () => { submitted += 1; return { found: true }; } };
  assert.deepEqual((await run(submitting, workflow, deps)).state.record, { found: true });
  assert.deepEqual((await operator(submitting, workflow)).state.pin.steps[step(0)], { label: 'read', attempt: 0, attemptsAllowed: 2, status: 'submitted' });
  assert.deepEqual([(await run(submitting, workflow, deps)).status, submitted], ['complete', 1]);
  // A stop the driver took ends the step where it is: no attempt is spent.
  const stopped = memoryStore(); driver = await open(stopped, workflow);
  await assert.rejects(runWorkflow(workflow, INPUT, withRecovery(driver, { runNode: async () => { driver.stop({ action: 'pause' }); throw driver.signal.reason; } })), fault('FROZEN_PAUSED'));
  await driver.close();
  assert.deepEqual((await operator(stopped, workflow)).state.pin.steps[step(0)], { label: 'read', attempt: 0, attemptsAllowed: 2, status: 'running' });
});

test('a runner that keeps what an attempt delivered answers a delivered step from its record: nothing runs twice and no attempt is spent', async () => {
  const strict = { ...SCHEMAS, Strict: { type: 'object', required: ['found'], properties: { found: { type: 'boolean' } }, additionalProperties: false } };
  const workflow = doc([{ node: 'extract', label: 'read', instructions: 'Read it.', out: 'Strict', as: 'record' }], { schemas: strict });
  const session = frozenStepSessionId(KEY, 'read', 'step', step(0), 0);
  const closed = []; const options = { wrap: { durableNodes: true }, closeStepSession: async (id) => { closed.push(id); } };
  /** A runner that keeps each attempt's record by its session id, as a runner on a durable conversation does. */
  const keeping = (deliver) => { const records = new Map(); const runner = { requests: 0, records, runNode: async ({ step: attempt }) => { if (!records.has(attempt.sessionId)) { runner.requests += 1; records.set(attempt.sessionId, deliver()); } return records.get(attempt.sessionId); } }; return runner; };
  // The process dies after the record was delivered and before its node committed: the next one reads the record.
  const store = memoryStore(); const good = keeping(() => ({ found: true }));
  await assert.rejects(run(store, workflow, good, { ...options, cut: 'read' }), /cut at read/);
  assert.deepEqual((await operator(store, workflow)).state.pin.steps[step(0)], { label: 'read', attempt: 0, attemptsAllowed: 2, status: 'submitted' });
  const resumed = await run(store, workflow, good, options);
  assert.deepEqual([resumed.status, resumed.state.record, good.requests, [...good.records.keys()], closed], ['complete', { found: true }, 1, [session], []]);
  // A record the interpreter refuses is refused again at every open, from the record: nothing is asked or spent again.
  const refused = memoryStore(); const bad = keeping(() => ({ found: 'yes' }));
  for (let opened = 0; opened < 3; opened += 1) await assert.rejects(run(refused, workflow, bad, options));
  assert.deepEqual([bad.requests, [...bad.records.keys()], closed, (await operator(refused, workflow)).state.pin.steps[step(0)]], [1, [session], [], { label: 'read', attempt: 0, attemptsAllowed: 2, status: 'submitted' }]);
  // The same runner without the option: a delivered step has spent its attempt, and the second attempt is a new session.
  const plain = memoryStore(); const again = keeping(() => ({ found: 'yes' }));
  for (let opened = 0; opened < 2; opened += 1) await assert.rejects(run(plain, workflow, again, { closeStepSession: options.closeStepSession }));
  assert.deepEqual([again.requests, [...again.records.keys()], closed], [2, [session, frozenStepSessionId(KEY, 'read', 'step', step(0), 1)], [session]]);
});

test('a submission the interpreter refuses spends its attempt: the step is run once more, then refused', async () => {
  const strict = { ...SCHEMAS, Strict: { type: 'object', required: ['found'], properties: { found: { type: 'boolean' } }, additionalProperties: false } };
  const workflow = doc([{ node: 'extract', label: 'read', instructions: 'Read it.', out: 'Strict', as: 'record' }], { schemas: strict });
  const session = (attempt) => frozenStepSessionId(KEY, 'read', 'step', step(0), attempt);
  const closed = []; const options = { closeStepSession: async (id) => { closed.push(id); } };
  const store = memoryStore(); let ran = 0;
  const invalid = { runNode: async () => { ran += 1; return { found: 'yes' }; } };
  await assert.rejects(run(store, workflow, invalid, options));
  assert.deepEqual([(await operator(store, workflow)).state.pin.steps[step(0)], closed], [{ label: 'read', attempt: 0, attemptsAllowed: 2, status: 'submitted' }, []]);
  await assert.rejects(run(store, workflow, invalid, options));
  assert.deepEqual([(await operator(store, workflow)).state.pin.steps[step(0)], closed], [{ label: 'read', attempt: 1, attemptsAllowed: 2, status: 'submitted' }, [session(0)]]);
  await assert.rejects(run(store, workflow, invalid, options), /^Error: read failed after 2 attempts$/);
  assert.deepEqual([ran, closed, (await operator(store, workflow)).state.pin.steps[step(0)].status], [2, [session(0), session(1)], 'failed']);
  // The second attempt may deliver what the first did not.
  const mended = memoryStore(); let attempts = 0;
  const deps = { runNode: async () => ({ found: (attempts += 1) > 1 ? true : 'yes' }) };
  await assert.rejects(run(mended, workflow, deps));
  assert.deepEqual([(await run(mended, workflow, deps)).state.record, attempts], [{ found: true }, 2]);
  assert.deepEqual((await operator(mended, workflow)).state.pin.steps[step(0)], { label: 'read', attempt: 1, attemptsAllowed: 2, status: 'submitted' });
});

test("a step's record and a route's decision are committed before the step runs and before the branch starts", async () => {
  const read = (label) => ({ node: 'extract', label, instructions: 'Read it.', out: 'Any', as: 'record' });
  const workflow = doc([{ node: 'route', label: 'triage', state: { text: 'hello' }, instructions: 'Which desk takes this?', branches: { calm: { criteria: 'a routine request', body: read('calm-read') }, angry: { criteria: 'an escalating complaint', body: read('angry-read') } } }]);
  const branch = `${step(0)}/branches/angry/body`;
  const order = [];
  // A store whose saves take a moment and say what had landed when they did.
  const slow = { open: async (bound) => {
    const journal = await memoryStore().open(bound); const held = Object.create(journal);
    held.save = async (state, note) => {
      await new Promise((resolve) => setTimeout(resolve, 5));
      const revision = await journal.save(state, note);
      order.push({ routes: Object.keys(state?.pin?.routes ?? {}), steps: Object.fromEntries(Object.entries(state?.pin?.steps ?? {}).map(([path, record]) => [path, record.status])) });
      return revision;
    };
    return held;
  } };
  const result = await run(slow, workflow, { runJudge: async () => { order.push('asked'); return choice('angry', 0.95); }, runNode: async ({ label }) => { order.push(`ran ${label}`); return { found: true }; } });
  assert.equal(result.status, 'complete');
  const ran = order.indexOf('ran angry-read');
  const decided = order.findIndex((entry) => entry.routes?.includes(step(0)));
  const admitted = order.findIndex((entry) => entry.steps?.[branch] === 'running');
  assert.ok(order.indexOf('asked') < decided && decided < ran, `the decision lands before its branch starts: ${JSON.stringify(order)}`);
  assert.ok(admitted !== -1 && admitted < ran, `the step's record lands before the step runs: ${JSON.stringify(order)}`);
});

test("a stop that lands while a step's record is being committed ends the step before it runs, with no attempt spent", async () => {
  const workflow = doc([{ node: 'extract', label: 'read', instructions: 'Read it.', out: 'Any', as: 'record' }]);
  for (const [action, code, message] of [['pause', 'FROZEN_PAUSED', 'Frozen run paused'], ['cancel', 'FROZEN_CANCELLED', 'Frozen run cancelled']]) {
    const inner = memoryStore(); let ran = 0, driver;
    // The save that carries the step's record takes the stop while it is in flight.
    const store = watched(inner, (write, state) => { if (write === 'save' && state?.pin?.steps?.[step(0)]?.status === 'running' && !driver.signal.aborted) driver.stop({ action, source: 'operator' }); });
    driver = await open(store, workflow);
    await assert.rejects(runWorkflow(workflow, INPUT, withRecovery(driver, { runNode: async () => { ran += 1; return { found: true }; } })), fault(code, message));
    await driver.close();
    const journal = await operator(inner, workflow);
    assert.deepEqual([ran, journal.state.status, journal.state.pin.steps[step(0)]], [0, action === 'pause' ? 'paused' : 'cancelled', { label: 'read', attempt: 0, attemptsAllowed: 2, status: 'running' }], action);
  }
});

test('a pause is committed and the next open runs again; a cancel outranks it and is never resumed; nothing follows a stop', async () => {
  const workflow = doc([tool('lookup')]); let dispatched = 0;
  const deps = { runEffect: async () => { dispatched += 1; return {}; } };
  const store = memoryStore(); let driver = await open(store, workflow);
  driver.stop({ action: 'pause', source: 'operator' });
  const paused = driver.signal.reason;
  assert.ok(paused instanceof RecoveryError && driver.signal.aborted);
  assert.deepEqual([paused.code, paused.message, paused.source], ['FROZEN_PAUSED', 'Frozen run paused', 'operator']);
  assert.throws(() => driver.checkStop(), (error) => error === paused);
  await assert.rejects(driver.wrapEffect(deps.runEffect)(params(workflow, step(0))), (error) => error === paused);
  await assert.rejects(driver.charge(1), (error) => error === paused);
  await assert.rejects(runWorkflow(workflow, INPUT, withRecovery(driver, deps)), (error) => error === paused);
  await driver.close(); let journal = await operator(store, workflow);
  assert.deepEqual([journal.state.status, journal.effects, journal.revision, dispatched], ['paused', [], 2, 0]);
  driver = await open(store, workflow);
  driver.checkStop();
  assert.equal((await runWorkflow(workflow, INPUT, withRecovery(driver, deps))).status, 'complete');
  driver.stop({ action: 'pause' });
  driver.stop({ action: 'cancel', source: 'owner' });
  driver.stop({ action: 'pause', source: 'late' });
  const cancelled = driver.signal.reason;
  assert.deepEqual([cancelled.code, cancelled.message, cancelled.source], ['FROZEN_CANCELLED', 'Frozen run cancelled', 'owner']);
  await driver.close(); journal = await operator(store, workflow);
  assert.deepEqual([journal.state.status, dispatched], ['cancelled', 1]);
  driver = await open(store, workflow);
  assert.throws(() => driver.checkStop(), fault('FROZEN_CANCELLED', 'Frozen run cancelled'));
  await driver.close();
  await assert.rejects(run(store, workflow, deps), fault('FROZEN_CANCELLED', 'Frozen run cancelled'));
  assert.equal(dispatched, 1);
  // A cancel cuts an effect in flight through its signal: whatever the adapter answers after it, the effect stays unknown.
  const flying = memoryStore(); driver = await open(flying, workflow);
  const cut = { runEffect: ({ signal }) => new Promise((resolve) => { signal.addEventListener('abort', () => resolve({ answered: 'late' }), { once: true }); setImmediate(() => driver.stop({ action: 'cancel' })); }) };
  await assert.rejects(runWorkflow(workflow, INPUT, withRecovery(driver, cut)), fault('FROZEN_CANCELLED', 'Frozen run cancelled'));
  await driver.close(); journal = await operator(flying, workflow);
  assert.deepEqual([journal.state.status, journal.effects.map((e) => [e.status, e.result])], ['cancelled', [['unknown', null]]]);
});

test('a pause lets an effect in flight complete and commit, and the run stops at the next seam; the next open continues with no second dispatch', async () => {
  const workflow = doc([tool('lookup'), tool('second')]); const dispatched = [];
  let driver;
  // The pause lands while `lookup` is in flight: its signal is not aborted, and its answer is kept.
  const deps = { runEffect: ({ node, signal }) => new Promise((resolve, reject) => {
    dispatched.push(node.label);
    signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    if (node.label !== 'lookup' || dispatched.length > 1) return resolve({ answered: node.label });
    driver.stop({ action: 'pause', source: 'operator' });
    setTimeout(() => resolve({ answered: 'lookup', aborted: signal.aborted }), 20);
  }) };
  const store = memoryStore(); driver = await open(store, workflow);
  await assert.rejects(runWorkflow(workflow, INPUT, withRecovery(driver, deps)), fault('FROZEN_PAUSED', 'Frozen run paused'));
  await driver.close();
  let journal = await operator(store, workflow);
  assert.deepEqual([journal.state.status, journal.effects.map((e) => [e.id, e.status, e.result?.value]), dispatched],
    ['paused', [[effect(step(0)), 'completed', { answered: 'lookup', aborted: false }]], ['lookup']]);
  const result = await run(store, workflow, deps);
  assert.deepEqual([result.status, dispatched], ['complete', ['lookup', 'second']]);
});

test('while a pause waits for an effect in flight, new work waits at the seam and is refused once the pause is taken; a cancel does not wait', async () => {
  const workflow = doc([tool('lookup'), tool('second')]);
  for (const action of ['pause', 'cancel']) {
    const store = memoryStore(); const driver = await open(store, workflow); const called = [];
    let release; const held = new Promise((resolve) => { release = resolve; });
    const runEffect = driver.wrapEffect(async ({ node, signal }) => {
      called.push(node.label);
      await Promise.race([held, new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }))]);
      return { answered: node.label };
    });
    const first = runEffect(params(workflow, step(0)));
    first.catch(() => {}); // A cancel rejects it before it is awaited.
    await new Promise((resolve) => setTimeout(resolve, 10));
    driver.stop({ action, source: 'operator' });
    const second = runEffect(params(workflow, step(1)));
    const order = [];
    second.then(() => order.push('second answered'), (error) => order.push(`second ${error.code}`));
    await new Promise((resolve) => setTimeout(resolve, 10));
    // A pause leaves the run unstopped while `lookup` is in flight; a cancel stops it at once.
    order.push(`stopped: ${driver.signal.aborted}`);
    release();
    const settled = await Promise.allSettled([first, second]);
    await driver.close();
    const journal = await operator(store, workflow);
    if (action === 'pause') {
      assert.deepEqual(settled.map((s) => s.status === 'fulfilled' ? s.value : s.reason.code), [{ answered: 'lookup' }, 'FROZEN_PAUSED']);
      assert.deepEqual(order, ['stopped: false', 'second FROZEN_PAUSED']);
      assert.deepEqual([journal.state.status, journal.effects.map((e) => [e.id, e.status]), called], ['paused', [[effect(step(0)), 'completed']], ['lookup']]);
    } else {
      assert.deepEqual(settled.map((s) => s.reason.code), ['FROZEN_CANCELLED', 'FROZEN_CANCELLED']);
      assert.deepEqual(order, ['second FROZEN_CANCELLED', 'stopped: true']);
      assert.deepEqual([journal.state.status, journal.effects.map((e) => [e.id, e.status]), called], ['cancelled', [[effect(step(0)), 'unknown']], ['lookup']]);
    }
  }
});

test('a pause waits for work a host holds for a running step, and is taken once it is released; a hold after the pause is taken is refused', async () => {
  const workflow = doc([tool('lookup'), tool('second')]);
  const store = memoryStore(); const driver = await open(store, workflow); const called = [];
  const runEffect = driver.wrapEffect(async ({ node }) => { called.push(node.label); return { answered: node.label }; });
  // A model node's request in flight, outside the driver's records: the pause asked now waits for it.
  const release = driver.hold();
  driver.stop({ action: 'pause', source: 'operator' });
  const next = runEffect(params(workflow, step(0)));
  const order = [];
  next.then(() => order.push('lookup answered'), (error) => order.push(`lookup ${error.code}`));
  await new Promise((resolve) => setTimeout(resolve, 10));
  order.push(`stopped: ${driver.signal.aborted}`);
  release();
  release();
  await next.catch(() => {});
  order.push(`stopped: ${driver.signal.aborted}`);
  assert.deepEqual(order, ['stopped: false', 'lookup FROZEN_PAUSED', 'stopped: true']);
  assert.throws(() => driver.hold(), fault('FROZEN_PAUSED', 'Frozen run paused'));
  await driver.close();
  const journal = await operator(store, workflow);
  assert.deepEqual([journal.state.status, journal.effects, called], ['paused', [], []]);
});

test('an escalation is one commit that names its own revision; every later open returns the same row and the same continuation', async () => {
  const workflow = doc([{ node: 'extract', label: 'read', instructions: 'Read it.', out: 'Any', as: 'record' }]);
  const row = { kind: 'gate', stage: 'review', summary: 'A person has to look.', state: { seen: 1 }, workflow_sha_used: 'sha-w', pin_sha256: 'sha-w', step_label: 'read', step_exec_id: null, cost_usd: 0.5, turns: 3, effect_calls: 1, evidence_dir: 'evidence' };
  const store = memoryStore(); let driver = await open(store, workflow);
  const escalated = await driver.escalate(row);
  assert.match(escalated.tail, new RegExp(`^${KEY}:escalated:[a-z0-9]{1,8}$`));
  assert.deepEqual(escalated, { ...row, tail: escalated.tail, revision: 2 });
  assert.equal(await driver.escalate({ ...row, kind: 'failure', summary: 'Fired again.' }), escalated);
  await driver.close(); let journal = await operator(store, workflow);
  assert.deepEqual(journal.notes.map((note) => [note.revision, note.kind, note.detail]), [[2, 'escalation', { kind: 'gate', stage: 'review', summary: 'A person has to look.', step_label: 'read', step_exec_id: null,
    workflow_sha_used: 'sha-w', cost_usd: 0.5, tail: escalated.tail, state_keys: ['seen'] }]]);
  assert.deepEqual(journal.state.escalation, escalated);
  driver = await open(store, workflow);
  assert.deepEqual([driver.escalation(), await driver.escalate({ ...row, kind: 'failure' })], [escalated, escalated]);
  await driver.close(); journal = await operator(store, workflow);
  // A step's identity names the continuation when the escalation is about a step.
  const named = memoryStore(); driver = await open(named, workflow);
  assert.equal((await driver.escalate({ ...row, step_exec_id: frozenStepId('step', step(0)) })).tail, `${KEY}:escalated:${frozenStepId('step', step(0))}`);
  await driver.close();
  // A row whose revision is no escalation commit is refused, and the refused open lets go of the journal.
  await operator(store, workflow, (held) => held.save({ ...held.state, escalation: { ...held.state.escalation, revision: 99 } }));
  await assert.rejects(open(store, workflow), fault('FROZEN_CHECKPOINT_INVALID', 'The escalation row names revision 99, which is not an escalation commit'));
  assert.equal((await operator(store, workflow)).state.escalation.revision, 99);
});

test("a commit that fails is the run's failure: every later call throws it, and no effect is admitted or dispatched after it", async () => {
  const workflow = doc([tool('lookup')]); const disk = new Error('disk full');
  let saves = 0, dispatched = 0;
  const inner = memoryStore();
  const driver = await open(watched(inner, (write) => { if (write === 'save' && (saves += 1) === 2) throw disk; }), workflow);
  await assert.rejects(driver.recovery.resume(nodeAt(workflow, step(0)), INPUT, undefined, step(0)), (error) => error === disk);
  assert.deepEqual([driver.signal.aborted, driver.signal.reason], [true, disk]);
  assert.throws(() => driver.checkStop(), (error) => error === disk);
  await assert.rejects(driver.wrapEffect(async () => { dispatched += 1; })(params(workflow, step(0))), (error) => error === disk);
  await assert.rejects(driver.recovery.commit(nodeAt(workflow, step(0)), INPUT, undefined, step(0)), (error) => error === disk);
  await assert.rejects(runWorkflow(workflow, INPUT, withRecovery(driver, { runEffect: async () => { dispatched += 1; } })), (error) => error === disk);
  await driver.close(); const journal = await operator(inner, workflow);
  assert.deepEqual([dispatched, journal.effects, journal.state.pin.input, journal.revision], [0, [], null, 1]);
});

test('a checkpoint is opened only when the driver could have written it for this run', async () => {
  const workflow = doc([tool('lookup')]);
  const fresh = memoryStore(); await operator(fresh, workflow);
  let driver = await open(fresh, workflow);
  assert.deepEqual([driver.resumed, driver.started, driver.generation], [true, false, 2]);
  await driver.close();
  assert.equal((await run(fresh, workflow, { runEffect: async () => ({}) })).status, 'complete');
  const orphaned = memoryStore();
  await operator(orphaned, workflow, (journal) => journal.admit('step:/root/steps/0#call:0', 'lookup', 'args', null));
  await assert.rejects(open(orphaned, workflow), fault('FROZEN_CHECKPOINT_INVALID', 'Existing frozen run has no checkpoint; retained workspace requires reconciliation'));
  const doctored = async (change) => {
    const store = memoryStore();
    await (await open(store, workflow)).close();
    await operator(store, workflow, (journal) => change(journal, journal.state));
    return store;
  };
  for (const change of [(journal, state) => journal.save({ ...state, schema: 'agentrun.frozen_run.v2' }), (journal, state) => journal.save({ ...state, adaptation: { done: [] } }),
    (journal, state) => journal.save({ ...state, pin: { ...state.pin, done: ['/root/steps/9'] } }), (journal, state) => journal.save({ ...state, status: 'finished' })]) {
    await assert.rejects(open(await doctored(change), workflow), fault('FROZEN_CHECKPOINT_INVALID', 'Invalid frozen recovery checkpoint'));
  }
  const listed = await doctored((journal, state) => journal.save({ ...state, clocks: [] }));
  const got = await open(listed, workflow).then(async (opened) => { await opened.close(); return 'the run opened'; }, (error) => `${error.code}: ${error.message}`);
  assert.equal(got, 'FROZEN_CHECKPOINT_INVALID: Invalid frozen recovery checkpoint', `a clocks table stored as a list is refused at open: it ended with ${got}`);
  // A key the driver no longer writes opens, and the open's own save drops it.
  const retired = await doctored((journal, state) => journal.save({ ...state, effectCalls: 7, lookSpendUsd: 0.25 }));
  assert.equal((await operator(retired, workflow)).state.effectCalls, 7);
  await (await open(retired, workflow)).close();
  const kept = (await operator(retired, workflow)).state;
  assert.deepEqual(['effectCalls' in kept, 'lookSpendUsd' in kept, kept.schema], [false, false, FROZEN_SNAPSHOT_SCHEMA]);
  // An effect with no input checkpoint behind it is a run the driver cannot place.
  const unplaced = await doctored((journal, state) => journal.admit('step:/root/steps/0#call:0', 'lookup', 'args', state));
  driver = await open(unplaced, workflow);
  assert.throws(() => driver.started, fault('FROZEN_CHECKPOINT_INVALID', 'Effects exist before the frozen input checkpoint'));
  await assert.rejects(driver.recovery.commit(nodeAt(workflow, step(0)), { n: Number.POSITIVE_INFINITY }, undefined, step(0)), fault('FROZEN_CHECKPOINT_INVALID', 'Non-finite workflow state'));
  await driver.close();
});

test('a run is bound to its workflow and to what the host binds beside it; a view moves paths, never the binding', async () => {
  const workflow = doc([tool('lookup')]); const bind = { config: { question: 'first', budget: 5 }, cwd: 'workspace' };
  const store = memoryStore(); let driver = await open(store, workflow, { bind });
  assert.deepEqual([driver.binding === recoveryBinding(workflow, bind), driver.binding === recoveryBinding(workflow)], [true, false]);
  assert.deepEqual(Object.keys(bindingDigests({ tools: ['a', 'b'] })), ['tools'], 'a part that is a list is one input, not one per item');
  await driver.close();
  await assert.rejects(open(store, workflow, { bind: { ...bind, config: { question: 'second', budget: 5 } } }), (error) => {
    fault('RUN_STORE_BINDING_MISMATCH', 'Run store binding mismatch: config.question changed since the run was bound')(error);
    assert.deepEqual(error.moved, ['config.question']);
    return true;
  });
  await assert.rejects(open(store, { ...workflow, name: 'renamed' }, { bind }), fault('RUN_STORE_BINDING_MISMATCH', 'Run store binding mismatch: workflow.name changed since the run was bound'));
  await assert.rejects(open(store, workflow), fault('RUN_STORE_BINDING_MISMATCH', 'Run store binding mismatch: config.budget (gone), config.question (gone), cwd (gone) changed since the run was bound'));
  await (await open(store, workflow, { bind: { cwd: 'workspace', config: { budget: 5, question: 'first' } } })).close();
  // The host runs a rewritten document: its paths resolve in the view, and the run stays bound to what was authored.
  const authored = doc([{ node: 'artifact', label: 'memo', type: 'brief', instructions: 'Write the memo.' }]);
  const view = doc([{ node: 'report', label: 'memo', instructions: 'Write the memo.' }]);
  driver = await open(memoryStore(), authored);
  assert.throws(() => driver.stepSession(step(0), 'memo', { attemptsAllowed: 2 }), fault('FROZEN_PATH_INVALID', /Only an LLM step has a session/));
  await driver.close(); driver = await open(memoryStore(), authored, { view });
  assert.deepEqual([driver.binding, driver.stepSession(step(0), 'memo', { attemptsAllowed: 2 }).status], [recoveryBinding(authored), 'running']);
  await driver.close();
});

test('every node kind runs under the driver and commits at its execution path; a chain never commits itself', async () => {
  const child = doc([code('child-seed', '() => ({ n: 1 })')], { name: 'child', input: { schemaId: 'Any' } });
  const workflow = doc([
    code('seed', "() => ({ items: ['a', 'b'], kind: 'left', count: 0 })"),
    tool('lookup'),
    { node: 'map', label: 'each', itemsPath: 'items', as: 'mapped', maxConcurrency: 1, body: code('per-item', '(s) => ({ seen: s.item })') },
    { node: 'loop', label: 'twice', body: code('count', '(s) => ({ count: s.count + 1 })'), until: { predicate: 'field_equals', path: 'count', value: 2 }, maxIters: 2 },
    { node: 'parallel', label: 'both', branches: [code('one', '() => ({ a: 1 })'), code('two', '() => ({ b: 2 })')] },
    { node: 'route', label: 'side', valuePath: 'kind', branches: { left: { body: code('went-left', "() => ({ went: 'left' })") }, right: { body: code('went-right', "() => ({ went: 'right' })") } } },
    { node: 'workflow', label: 'child', workflow: child, input: {}, out: 'Out', as: 'childOut' },
    { node: 'chain', steps: [code('nested', '() => ({ nested: true })')] },
    { node: 'extract', label: 'read', instructions: 'Read it.', out: 'Any', as: 'record' },
  ]);
  const store = memoryStore(); const committed = []; let adapters = 0;
  const deps = { runEffect: async () => { adapters += 1; return {}; }, runNode: async () => { adapters += 1; return { found: true }; } };
  const driver = await open(store, workflow);
  const wrapped = withRecovery(driver, deps);
  wrapped.recovery = { ...wrapped.recovery, commit: (node, state, item, path) => { committed.push(path); return driver.recovery.commit(node, state, item, path); } };
  const result = await runWorkflow(workflow, INPUT, wrapped);
  await driver.close();
  assert.deepEqual([result.status, result.state.went, result.state.count, result.state.childOut, adapters], ['complete', 'left', 2, { ok: true }, 2]);
  const journal = await operator(store, workflow);
  assert.deepEqual(journal.state.pin.done, committed);
  assert.equal(new Set(committed).size, committed.length);
  const kinds = committed.map((path) => nodeAt(workflow, path)?.node);
  assert.ok(!kinds.includes(undefined) && !kinds.includes('chain'), kinds.join(' '));
  assert.deepEqual([...new Set(kinds)].sort(), ['call', 'code', 'extract', 'loop', 'map', 'parallel', 'route', 'workflow']);
  for (const path of [step(0), step(1), `${step(2)}/items/1/body`, `${step(3)}/iterations/1/body`, `${step(4)}/branches/0`, `${step(5)}/branches/left/body`, `${step(6)}/workflow/root/steps/0`, step(7, 0), step(8), step(9)]) assert.ok(committed.includes(path), path);
  assert.deepEqual([(await run(store, workflow, deps)).status, adapters], ['complete', 2]);
});
