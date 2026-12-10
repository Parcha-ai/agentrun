// Under recovery, a call the host says only reads (deps.effectOf) changed nothing outside the run, so an admission it
// never completed is retracted rather than left unknown: a cut read leaves a note, and the next process runs it again
// with no reconcile. A write is still refused until the host reconciles it, and so is a read on a journal that cannot
// retract. A completed effect is never retracted.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { runWorkflow } from '@parcha/agentrun-dsl';
import { openRecovery, withRecovery, memoryStore, fileStore, openJournal, recoveryBound, RecoveryError } from '@parcha/agentrun-dsl/recovery';
import { frozenEffectId } from '../dist/recovery/frozen-snapshot.js';

const scratch = mkdtempSync(join(tmpdir(), 'agentrun-recovery-reads-'));
after(() => rmSync(scratch, { recursive: true, force: true }));

const KEY = 'run-1';
const SCHEMAS = { In: { type: 'object', properties: { docs: { type: 'array' } } }, Out: { type: 'object' }, Any: { type: 'object' } };
const pages = (extra = {}) => ({ node: 'call', label: 'pages', via: 'tool', tool: 'pdf_pages', args: { path: 'a.pdf' }, out: 'Any', as: 'pages', deadline_s: 5, ...extra });
const finish = { node: 'code', label: 'finish', code: '() => ({ final: { ok: true } })' };
const workflowOf = (call = pages()) => ({ v: 2, name: 'reads', schemas: SCHEMAS, output: { schemaId: 'Out', path: 'final' }, root: { node: 'chain', steps: [call, finish] } });
const ID = frozenEffectId('step', '/root/steps/0', 0);
const readsOnly = ({ tool }) => (tool === 'pdf_pages' ? 'read' : 'write');
const fault = (code) => (error) => { assert.ok(error instanceof RecoveryError, String(error)); assert.equal(error.code, code, error.message); return true; };

/** A journal kept in memory with no owner lock, as a store whose dead owner's lock was released: a later process takes
 *  the run while the killed one still holds its handle. `record()` is the journal as stored. */
function unlocked() {
  let record;
  const backend = { acquire: async () => async () => {}, read: async () => record && structuredClone(record), write: async (next) => { record = structuredClone(next); } };
  return { open: (bound) => openJournal(backend, bound), record: () => record };
}
/** The same store, its journal without `retract`: a store written before it. */
const withoutRetract = (store) => ({ open: async (bound) => {
  const journal = await store.open(bound);
  return new Proxy(journal, { get: (target, name) => (name === 'retract' ? undefined : Reflect.get(target, name, target)) });
} });
/** One process of the run: open, run under the driver, let go. */
async function run(store, workflow, deps, { input = {}, ...options } = {}) {
  const driver = await openRecovery(store, workflow, { key: KEY, ...options });
  try { return await runWorkflow(workflow, input, withRecovery(driver, deps)); } finally { await driver.close(); }
}
/** The journal as the next process finds it: its effects, and the details of its retraction notes. */
async function held(store, workflow) {
  const journal = await store.open(recoveryBound(workflow));
  try { return { effects: journal.effects(), notes: journal.notes().filter((note) => note.kind === 'effect_retracted').map((note) => note.detail) }; }
  finally { await journal.close(); }
}

test('a read that throws under recovery is retracted with a note, and the next process runs it again', async () => {
  const store = memoryStore(); const workflow = workflowOf(); let calls = 0;
  await assert.rejects(run(store, workflow, { effectOf: readsOnly, runEffect: async () => { calls += 1; throw new Error('connection reset'); } }), /connection reset/);
  const journal = await held(store, workflow);
  assert.deepEqual(journal.effects, [], 'no unknown effect is left for the read');
  assert.deepEqual(journal.notes, [{ id: ID, label: 'pages', why: 'abandoned' }]);
  const resumed = await run(store, workflow, { effectOf: readsOnly, runEffect: async () => { calls += 1; return { pages: 3 }; } });
  assert.deepEqual([resumed.status, resumed.state.pages, calls], ['complete', { pages: 3 }, 2]);
});

test('a read its deadline cut is retracted, and the next process gives it a deadline of its own', async () => {
  const store = memoryStore(); const workflow = workflowOf(pages({ deadline_s: 0.05 })); let calls = 0;
  const cooperative = ({ signal }) => new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
  await assert.rejects(run(store, workflow, { effectOf: readsOnly, runEffect: (params) => { calls += 1; return cooperative(params); } }));
  assert.deepEqual((await held(store, workflow)).effects, []);
  await new Promise((resolve) => setTimeout(resolve, 80));
  const resumed = await run(store, workflow, { effectOf: readsOnly, runEffect: async () => { calls += 1; return { pages: 1 }; } });
  assert.deepEqual([resumed.status, calls], ['complete', 2]);
});

test('a process that ended mid-read: the next one retracts the read with a note and dispatches it once more', async () => {
  const store = unlocked(); const workflow = workflowOf(); let calls = 0, answer;
  const first = await openRecovery(store, workflow, { key: KEY });
  const dying = runWorkflow(workflow, {}, withRecovery(first, { effectOf: readsOnly, runEffect: () => { calls += 1; return new Promise((resolve) => { answer = resolve; }); } }));
  while (!answer) await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(store.record().effects.map((effect) => [effect.id, effect.status]), [[ID, 'unknown']]);
  const resumed = await run(store, workflow, { effectOf: readsOnly, runEffect: async () => { calls += 1; return { pages: 2 }; } });
  assert.deepEqual([resumed.status, resumed.state.pages, calls], ['complete', { pages: 2 }, 2]);
  assert.deepEqual(store.record().effects.map((effect) => [effect.id, effect.status]), [[ID, 'completed']]);
  assert.deepEqual(store.record().notes.filter((note) => note.kind === 'effect_retracted').map((note) => note.detail),
    [{ id: ID, label: 'pages', why: 'resumed: the previous process ended mid-read' }]);
  // The killed process was only slow: its late answer commits nothing.
  answer({ late: true });
  await assert.rejects(dying);
  await first.close();
  assert.deepEqual(store.record().effects.map((effect) => [effect.status, effect.result.value]), [['completed', { pages: 2 }]]);
});

test('a write left unknown, or a read on a journal without retract, is still refused at resume (the controls)', async () => {
  for (const [name, effectOf, wrap] of [['write', undefined, (store) => store], ['read without retract', readsOnly, withoutRetract]]) {
    const store = wrap(memoryStore()); const workflow = workflowOf(); let calls = 0;
    const deps = { ...(effectOf ? { effectOf } : {}), runEffect: async () => { calls += 1; throw new Error('the process died'); } };
    await assert.rejects(run(store, workflow, deps), /the process died/, name);
    await assert.rejects(run(store, workflow, deps), fault('FROZEN_EFFECT_UNKNOWN'), name);
    assert.equal(calls, 1, `${name}: never dispatched again`);
  }
});

test('on a journal without retract a read is no read: cut beside a failing sibling, the run says it is uncertain, as its resume refuses it', async () => {
  const both = { v: 2, name: 'reads', schemas: SCHEMAS, output: { schemaId: 'Any', path: 'saved' }, root: { node: 'parallel', label: 'both', branches: [
    pages(), { node: 'call', label: 'save', via: 'tool', tool: 'web_save', args: {}, out: 'Any', as: 'saved', deadline_s: 5 },
  ] } };
  for (const [name, wrap, retracts] of [['with retract', (store) => store, true], ['without retract', withoutRetract, false]]) {
    const store = wrap(memoryStore());
    const driver = await openRecovery(store, both, { key: KEY });
    try {
      assert.equal(driver.retracts, retracts, `${name}: the driver says whether its journal can take back a read`);
      let began; const inFlight = new Promise((resolve) => { began = resolve; });
      const runEffect = async ({ node, signal }) => {
        // The read settles 20 ms after it is cut (an adapter that does not stop at once), so it is cut in flight.
        if (node.tool === 'pdf_pages') { began(); return new Promise((_, reject) => signal.addEventListener('abort', () => setTimeout(() => reject(signal.reason), 20), { once: true })); }
        await inFlight; throw new Error('the save failed');
      };
      const failed = await runWorkflow(both, {}, withRecovery(driver, { effectOf: readsOnly, runEffect })).then(() => undefined, (error) => error);
      assert.match(String(failed?.message), /the save failed/, name);
      if (retracts) assert.doesNotMatch(String(failed.message), /uncertain/, `${name}: the read is taken back, nothing to reconcile`);
      else assert.match(String(failed.message), /uncertain/, `${name}: the read stays an effect of unknown outcome, as its resume reads it`);
    } finally { await driver.close(); }
  }
});

test('a journal retracts an effect not completed, in one commit with a note, and refuses to retract a completed one', async () => {
  for (const store of [memoryStore(), fileStore(mkdtempSync(join(scratch, 'run-')))]) {
    const journal = await store.open({ binding: 'b' });
    assert.equal(typeof journal.retract, 'function');
    await journal.admit('e1', 'lookup', 'args-1', {});
    await journal.admit('e2', 'pages', 'args-2', {});
    await journal.complete('e1', { value: 1 }, {});
    const before = journal.revision;
    await journal.retract('e2', { id: 'e2', label: 'pages', why: 'abandoned' });
    assert.equal(journal.revision, before + 1);
    await assert.rejects(journal.retract('e1', { id: 'e1' }), (error) => error instanceof RecoveryError && /completed/.test(error.message));
    await assert.rejects(journal.retract('e9', { id: 'e9' }), RecoveryError);
    await journal.close();
    const next = await store.open({ binding: 'b' });
    assert.deepEqual(next.effects().map((effect) => [effect.id, effect.status]), [['e1', 'completed']]);
    assert.deepEqual(next.notes().map((note) => [note.revision, note.kind, note.detail]), [[before + 1, 'effect_retracted', { id: 'e2', label: 'pages', why: 'abandoned' }]]);
    await next.close();
  }
});

test('in the keyed layout a read a killed process left in a map item is retracted from the item, and the resume completes it', async () => {
  const MAP = '/root/steps/0';
  const workflow = { v: 2, name: 'each', schemas: SCHEMAS, input: { schemaId: 'In' }, output: { schemaId: 'Out', path: 'final' },
    root: { node: 'chain', steps: [{ node: 'map', label: 'each', itemsPath: 'docs', as: 'pages', maxConcurrency: 1, body: pages({ args: { path: '{item}' } }) }, finish] } };
  const input = { docs: ['a.pdf', 'b.pdf'] };
  const store = unlocked(); const calls = []; let answer;
  const first = await openRecovery(store, workflow, { key: KEY, layout: 'v4' });
  const dying = runWorkflow(workflow, input, withRecovery(first, { effectOf: readsOnly, runEffect: ({ input: args }) => {
    calls.push(args.path);
    return args.path === 'b.pdf' ? new Promise((resolve) => { answer = resolve; }) : Promise.resolve({ pages: 1 });
  } }));
  while (!answer) await new Promise((resolve) => setImmediate(resolve));
  const cut = frozenEffectId('step', `${MAP}/items/1/body`, 0);
  assert.deepEqual(store.record().items[`${MAP}/items/1`].effects, [cut], 'the item record lists the read in flight');
  const resumed = await run(store, workflow, { effectOf: readsOnly, runEffect: async ({ input: args }) => { calls.push(args.path); return { pages: 2 }; } }, { input, layout: 'v4' });
  assert.equal(resumed.status, 'complete');
  assert.deepEqual(calls, ['a.pdf', 'b.pdf', 'b.pdf']);
  const record = store.record();
  assert.equal(record.state.schema, 'agentrun.frozen_run.v4');
  assert.deepEqual(record.items[`${MAP}/items/1`].effects, [cut], 'listed once, as the effect admitted again');
  assert.deepEqual(record.effects.map((effect) => [effect.id, effect.status]).sort(), [[frozenEffectId('step', `${MAP}/items/0/body`, 0), 'completed'], [cut, 'completed']].sort());
  assert.deepEqual(record.notes.filter((note) => note.kind === 'effect_retracted').map((note) => note.detail.id), [cut]);
  answer({ late: true });
  await assert.rejects(dying);
  await first.close();
  // A third process opens the run, item records and all, with nothing to retract or refuse.
  assert.equal((await run(store, workflow, { effectOf: readsOnly, runEffect: async () => { throw new Error('never dispatched'); } }, { input, layout: 'v4' })).status, 'complete');
});

test('in the keyed layout a read that throws in a map item is retracted from the item record in the same process', async () => {
  const MAP = '/root/steps/0';
  const workflow = { v: 2, name: 'each', schemas: SCHEMAS, input: { schemaId: 'In' }, output: { schemaId: 'Out', path: 'final' },
    root: { node: 'chain', steps: [{ node: 'map', label: 'each', itemsPath: 'docs', as: 'pages', maxConcurrency: 1, body: pages({ args: { path: '{item}' } }) }, finish] } };
  const input = { docs: ['a.pdf', 'b.pdf'] }; const store = unlocked();
  await assert.rejects(run(store, workflow, { effectOf: readsOnly, runEffect: async ({ input: args }) => { if (args.path === 'b.pdf') throw new Error('connection reset'); return { pages: 1 }; } }, { input, layout: 'v4' }), /connection reset/);
  const record = store.record();
  const cut = frozenEffectId('step', `${MAP}/items/1/body`, 0);
  assert.ok(!record.effects.some((effect) => effect.id === cut));
  assert.ok(!(record.items[`${MAP}/items/1`]?.effects ?? []).includes(cut), 'no item record lists the retracted read');
  const resumed = await run(store, workflow, { effectOf: readsOnly, runEffect: async () => ({ pages: 2 }) }, { input, layout: 'v4' });
  assert.equal(resumed.status, 'complete');
});

test('a process that ends right after a read is retracted leaves no expired deadline behind: the resume runs the read', async () => {
  // The store takes the commit that retracts the read, then refuses every later one, as a process that died there.
  let record, dead = false, retractions = 0;
  const backend = { acquire: async () => async () => {}, read: async () => record && structuredClone(record), write: async (next) => {
    if (dead) throw new Error('the process ended');
    record = structuredClone(next);
    const now = next.notes.filter((note) => note.kind === 'effect_retracted').length;
    if (now > retractions) { retractions = now; dead = true; }
  } };
  const store = { open: (bound) => openJournal(backend, bound) };
  const workflow = workflowOf(pages({ deadline_s: 0.05 })); let calls = 0;
  const cooperative = ({ signal }) => new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
  await assert.rejects(run(store, workflow, { effectOf: readsOnly, runEffect: (params) => { calls += 1; return cooperative(params); } }));
  assert.ok(dead, 'the retraction landed and nothing after it');
  dead = false;
  await new Promise((resolve) => setTimeout(resolve, 80));
  const resumed = await run(store, workflow, { effectOf: readsOnly, runEffect: async () => { calls += 1; return { pages: 1 }; } });
  assert.deepEqual([resumed.status, calls], ['complete', 2], 'the read ran again with a deadline of its own');
});

test('a collecting map under recovery collects an item whose read its deadline cut, even when the read never settles', async () => {
  const workflow = { v: 2, name: 'each', schemas: SCHEMAS, input: { schemaId: 'In' }, output: { schemaId: 'Out', path: 'final' },
    root: { node: 'chain', steps: [{ node: 'map', label: 'each', itemsPath: 'docs', as: 'pages', maxConcurrency: 2, onItemFailure: 'collect', failedAs: 'missed', body: pages({ args: { path: '{item}' }, deadline_s: 0.05 }) }, finish] } };
  for (const layout of [undefined, 'v4']) {
    const store = memoryStore();
    const out = await run(store, workflow, { effectOf: readsOnly, runEffect: ({ input: args }) => (args.path === 'slow.pdf' ? new Promise(() => {}) : Promise.resolve({ pages: 1 })) }, { input: { docs: ['a.pdf', 'slow.pdf'] }, ...(layout ? { layout } : {}) });
    assert.equal(out.status, 'complete', `${layout ?? 'whole'}: the map collected the cut read instead of stopping`);
    assert.equal(out.state.missed.length, 1);
    assert.deepEqual((await held(store, workflow)).effects.filter((effect) => effect.status !== 'completed'), [], 'nothing left unknown');
  }
});

const collecting = (deadline_s = 0.05) => ({ v: 2, name: 'each', schemas: SCHEMAS, input: { schemaId: 'In' }, output: { schemaId: 'Out', path: 'final' },
  root: { node: 'chain', steps: [{ node: 'map', label: 'each', itemsPath: 'docs', as: 'pages', maxConcurrency: 2, onItemFailure: 'collect', failedAs: 'missed', body: pages({ args: { path: '{item}' }, deadline_s }) }, finish] } });

test('a read a resume retracted and admitted again is retracted again when its new attempt is cut: the map collects it', async () => {
  const workflow = collecting(5);
  const input = { docs: ['a.pdf', 'slow.pdf'] };
  const store = unlocked(); let hold;
  const first = await openRecovery(store, workflow, { key: KEY });
  const dying = runWorkflow(workflow, input, withRecovery(first, { effectOf: readsOnly, runEffect: ({ input: args }) => (args.path === 'slow.pdf' ? new Promise((resolve) => { hold = resolve; }) : Promise.resolve({ pages: 1 })) }));
  while (!hold) await new Promise((resolve) => setImmediate(resolve));
  // The next process: the read left unknown is retracted and admitted again, and this attempt is cut by a stop.
  const stop = new AbortController();
  const resumed = run(store, workflow, { effectOf: readsOnly, signal: stop.signal, runEffect: ({ input: args, signal }) => (args.path === 'slow.pdf'
    ? new Promise((_resolve, reject) => { setTimeout(() => stop.abort(new Error('stopped')), 20); signal.addEventListener('abort', () => reject(signal.reason), { once: true }); })
    : Promise.resolve({ pages: 1 })) }, { input });
  await assert.rejects(resumed);
  const journal = await held(store, workflow);
  assert.deepEqual(journal.effects.filter((effect) => effect.status !== 'completed'), [], 'the second admission was retracted too');
  hold({ late: true }); await assert.rejects(dying); await first.close();
});

test('a read that reports its stopped call from its abort handler, after its retraction started, does not fail the run', async () => {
  const store = memoryStore();
  const out = await run(store, collecting(), { effectOf: readsOnly, runEffect: ({ input: args, signal, call }) => (args.path === 'slow.pdf'
    ? new Promise((_resolve, reject) => signal.addEventListener('abort', () => { call({ stopped: true }); setTimeout(() => reject(signal.reason), 10); }, { once: true }))
    : Promise.resolve({ pages: 1 })) }, { input: { docs: ['a.pdf', 'slow.pdf'] } });
  assert.equal(out.status, 'complete');
  assert.equal(out.state.missed.length, 1);
  assert.deepEqual((await held(store, collecting())).effects.filter((effect) => effect.status !== 'completed'), [], 'nothing left unknown');
});

test('a deadline that fires while a read\'s receipt is being written leaves the receipt and fails nothing', async () => {
  // A store slow to take the slow read's completion: its deadline fires while the receipt is written.
  let record;
  const backend = { acquire: async () => async () => {}, read: async () => record && structuredClone(record), write: async (next) => {
    if (next.effects.some((effect) => effect.status === 'completed' && /items\/1/.test(effect.id))) await new Promise((resolve) => setTimeout(resolve, 150));
    record = structuredClone(next);
  } };
  const store = { open: (bound) => openJournal(backend, bound) };
  const out = await run(store, collecting(0.1), { effectOf: readsOnly, runEffect: ({ input: args }) => (args.path === 'slow.pdf' ? new Promise((resolve) => setTimeout(() => resolve({ pages: 2 }), 40)) : Promise.resolve({ pages: 1 })) }, { input: { docs: ['a.pdf', 'slow.pdf'] } });
  assert.equal(out.status, 'complete', 'the driver did not fail on a retraction of a completed receipt');
});

test('a retracted read whose old clock a later commit carried back still gets a deadline of its own at the resume', async () => {
  // Every record the store took, in order: a sibling's completion can write state read before the retraction, so the
  // test puts the admission's state (with the read's clock) back after the retraction, as that commit would.
  const writes = []; let record;
  const backend = { acquire: async () => async () => {}, read: async () => record && structuredClone(record), write: async (next) => { record = structuredClone(next); writes.push(structuredClone(next)); } };
  const store = { open: (bound) => openJournal(backend, bound) };
  const workflow = workflowOf(pages({ deadline_s: 0.05 })); let calls = 0;
  const cooperative = ({ signal }) => new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
  await assert.rejects(run(store, workflow, { effectOf: readsOnly, runEffect: (params) => { calls += 1; return cooperative(params); } }));
  const admitted = writes.find((one) => one.effects.some((effect) => effect.id === ID));
  assert.ok(admitted && record.notes.some((note) => note.kind === 'effect_retracted'), 'admitted, then retracted');
  record = { ...record, state: admitted.state };
  await new Promise((resolve) => setTimeout(resolve, 80));
  const resumed = await run(store, workflow, { effectOf: readsOnly, runEffect: async () => { calls += 1; return { pages: 1 }; } });
  assert.deepEqual([resumed.status, calls], ['complete', 2]);
});
