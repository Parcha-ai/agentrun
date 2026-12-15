// Serve's run journal (workflow/store.ts documentStore) takes back a read's admission (RecoveryJournal.retract), as the
// DSL's own journals do: the effect leaves the run's listing and its map item's record in one commit with an
// `effect_retracted` note, its document goes, so the read admitted again starts clean, and a completed one is refused.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { BACKGROUND_CONTEXT as ctx } from '@earendil-works/chord/context';
import { createModels } from '@earendil-works/pi-ai/models';
import { Harness, createRegistry } from '@earendil-works/pi-durable';
import { openNodeSqliteStorage } from '@earendil-works/pi-durable/storage/sqlite/node';
import { runWorkflow } from '@parcha/agentrun-dsl';
import { RecoveryError, openRecovery, withRecovery } from '@parcha/agentrun-dsl/recovery';
import { documentStore, effectKey } from '../dist/workflow/store.js';
import { durableDoc } from './durable-file.mjs';

const root = mkdtempSync(join(tmpdir(), 'agentrun-journal-retract-'));
after(() => rmSync(root, { recursive: true, force: true }));
const open = async (file) => Harness.open(await openNodeSqliteStorage(file), { registry: createRegistry(), models: createModels() }, ctx);
const BOUND = { binding: 'binding-1' };
const fileOf = () => join(mkdtempSync(join(root, 'run-')), 'run.sqlite');

test('documentStore retracts an effect not completed, in one commit with a note; a later open finds neither it nor its document', async () => {
  const file = fileOf();
  const harness = await open(file);
  const journal = await documentStore(harness, 'run-1').open(BOUND);
  assert.equal(typeof journal.retract, 'function', 'the document store can retract');
  await journal.admit('e1', 'lookup', 'args-1', { phase: 1 });
  await journal.admit('e2', 'pages', 'args-2', { phase: 2 });
  await journal.complete('e1', { value: 1 }, { phase: 3 });
  const before = journal.revision;
  await journal.retract('e2', { id: 'e2', label: 'pages', why: 'abandoned' }, { phase: 4 });
  assert.equal(journal.revision, before + 1, 'one commit');
  assert.equal(journal.effect('e2'), undefined);
  assert.deepEqual(journal.notes().map((note) => [note.revision, note.kind]), [[before + 1, 'effect_retracted']]);
  await assert.rejects(journal.retract('e1', { id: 'e1' }), (error) => error instanceof RecoveryError && /completed/.test(error.message), 'a receipt is never retracted');
  await assert.rejects(journal.retract('e9', { id: 'e9' }), RecoveryError, 'nor an effect never admitted');
  assert.equal(journal.revision, before + 1, 'a refused retraction commits nothing');
  await journal.close();
  await harness.close(ctx);
  assert.equal(durableDoc(file, 'agentrun.effects', effectKey('run-1', 'e2')), undefined, 'the effect document is gone');
  const again = await open(file);
  const next = await documentStore(again, 'run-1').open(BOUND);
  assert.deepEqual(next.effects().map((effect) => [effect.id, effect.status]), [['e1', 'completed']]);
  assert.deepEqual(next.state, { phase: 4 }, 'the state committed with the retraction');
  assert.deepEqual(next.notes().map((note) => [note.revision, note.kind, note.detail]), [[before + 1, 'effect_retracted', { id: 'e2', label: 'pages', why: 'abandoned' }]]);
  await next.close();
  await again.close(ctx);
});

test('documentStore: a read retracted and admitted again under its id starts clean, with no calls, intent or args of the first', async () => {
  const file = fileOf();
  const harness = await open(file);
  const first = await documentStore(harness, 'run-1').open(BOUND);
  await first.admit('e1', 'pages', 'args-1', {}, 'session-1', { tool: 'pdf_pages', argsHash: 'args-1' }, { path: 'a.pdf' });
  await first.called('e1', [{ tool: 'pdf_pages', status: 'stopped' }]);
  await first.retract('e1', { id: 'e1' });
  assert.equal(await first.admit('e1', 'pages', 'args-1', {}), 'new', 'admitted anew, not returned as it stood');
  await first.close();
  const next = await documentStore(harness, 'run-1').open(BOUND);
  assert.deepEqual(next.effect('e1'), { id: 'e1', name: 'pages', argsHash: 'args-1', status: 'unknown', session: null, result: null });
  await next.close();
  await harness.close(ctx);
  const stored = durableDoc(file, 'agentrun.effects', effectKey('run-1', 'e1'));
  assert.deepEqual([stored.calls, stored.intent, stored.args], [undefined, undefined, undefined], JSON.stringify(stored));
});

test('documentStore: an effect a map item owns is retracted from that item\'s record, whether or not the commit rewrites the item', async () => {
  const harness = await open(fileOf());
  const journal = await documentStore(harness, 'run-1').open(BOUND);
  const listing = (path, ...effects) => () => ({ items: { [path]: { effects, revision: 0 } } });
  await journal.admit('e1', 'pages', 'args-1', {}, null, undefined, undefined, listing('P', 'e1'), 'P');
  await journal.admit('e2', 'pages', 'args-2', {}, null, undefined, undefined, listing('Q', 'e2'), 'Q');
  // e1's retraction writes no item: its item's record is found by the owner its admission named. e2's rewrites its item
  // as the driver computed it, the effect still admitted then.
  await journal.retract('e1', { id: 'e1' });
  await journal.retract('e2', { id: 'e2' }, {}, listing('Q', 'e2'));
  await journal.close();
  const next = await documentStore(harness, 'run-1').open(BOUND);
  assert.deepEqual((await next.items(['P', 'Q'])).map((item) => item.effects), [[], []]);
  assert.deepEqual(next.effects(), [], 'no item record brings a retracted effect back');
  await next.close();
  await harness.close(ctx);
});

// The keyed layout through the recovery driver: a map whose item b's read is in flight when its process ends. The
// item's record lists the read; the next process retracts it from that record, runs it again and completes.
const MAP = '/root/steps/0';
const SCHEMAS = { In: { type: 'object', properties: { docs: { type: 'array' } } }, Out: { type: 'object' }, Any: { type: 'object' } };
const keyed = { v: 2, name: 'each', schemas: SCHEMAS, input: { schemaId: 'In' }, output: { schemaId: 'Out', path: 'final' }, root: { node: 'chain', steps: [
  { node: 'map', label: 'each', itemsPath: 'docs', as: 'pages', maxConcurrency: 1, body: { node: 'call', label: 'pages', via: 'tool', tool: 'pdf_pages', args: { path: '{item}' }, out: 'Any', as: 'pages', deadline_s: 5 } },
  { node: 'code', label: 'finish', code: '() => ({ final: { ok: true } })' },
] } };
const readsOnly = ({ tool }) => (tool === 'pdf_pages' ? 'read' : 'write');
const itemOf = (file, index) => durableDoc(file, 'agentrun.items', effectKey('run-1', `${MAP}/items/${index}`));

test('documentStore in the keyed layout: a read a dead process left in a map item is retracted from the item record, and the resume completes it', async () => {
  const file = fileOf();
  const harness = await open(file);
  // One owner across both processes: the second open takes the journal over, as a run's next invocation does.
  const store = documentStore(harness, 'run-1', { owner: 'task-1' });
  const calls = []; let answer;
  const dying = await openRecovery(store, keyed, { key: 'run-1', layout: 'v4' });
  const cut = runWorkflow(keyed, { docs: ['a.pdf', 'b.pdf'] }, withRecovery(dying, { effectOf: readsOnly, runEffect: ({ input }) => {
    calls.push(input.path);
    return input.path === 'b.pdf' ? new Promise((resolve) => { answer = resolve; }) : Promise.resolve({ pages: 1 });
  } }));
  while (!answer) await new Promise((resolve) => setImmediate(resolve));
  const [read] = itemOf(file, 1).effects;
  assert.ok(read, 'item b lists its read in flight');
  const resumed = await openRecovery(store, keyed, { key: 'run-1', layout: 'v4' });
  try {
    const out = await runWorkflow(keyed, { docs: ['a.pdf', 'b.pdf'] }, withRecovery(resumed, { effectOf: readsOnly, runEffect: async ({ input }) => { calls.push(input.path); return { pages: 2 }; } }));
    assert.equal(out.status, 'complete', JSON.stringify(out));
  } finally { await resumed.close(); }
  assert.deepEqual(calls, ['a.pdf', 'b.pdf', 'b.pdf'], 'b ran again');
  assert.deepEqual(itemOf(file, 1).effects, [read], 'listed once, as the read admitted again');
  const driver = durableDoc(file, 'agentrun.driver', 'run-1');
  assert.deepEqual(driver.notes.filter((note) => note.kind === 'effect_retracted').map((note) => note.detail.id), [read]);
  assert.ok(!driver.effects.includes(read), 'the run lists the item\'s read only through the item');
  assert.equal(durableDoc(file, 'agentrun.effects', effectKey('run-1', read)).status, 'completed');
  answer({ late: true });
  await cut.catch(() => undefined);
  await dying.close().catch(() => undefined);
  await harness.close(ctx);
});

test('documentStore in the keyed layout: a read that throws in a map item is retracted from its item record in the same process', async () => {
  const file = fileOf();
  const harness = await open(file);
  const store = documentStore(harness, 'run-1');
  const driver = await openRecovery(store, keyed, { key: 'run-1', layout: 'v4' });
  try {
    await assert.rejects(runWorkflow(keyed, { docs: ['a.pdf', 'b.pdf'] }, withRecovery(driver, { effectOf: readsOnly, runEffect: async ({ input }) => {
      if (input.path === 'b.pdf') throw new Error('connection reset');
      return { pages: 1 };
    } })), /connection reset/);
  } finally { await driver.close(); }
  assert.deepEqual(itemOf(file, 1)?.effects ?? [], [], 'no item record lists the retracted read');
  const notes = durableDoc(file, 'agentrun.driver', 'run-1').notes.filter((note) => note.kind === 'effect_retracted');
  assert.equal(notes.length, 1);
  assert.equal(durableDoc(file, 'agentrun.effects', effectKey('run-1', notes[0].detail.id)), undefined);
  const resumed = await openRecovery(store, keyed, { key: 'run-1', layout: 'v4' });
  try { assert.equal((await runWorkflow(keyed, { docs: ['a.pdf', 'b.pdf'] }, withRecovery(resumed, { effectOf: readsOnly, runEffect: async () => ({ pages: 2 }) }))).status, 'complete'); }
  finally { await resumed.close(); }
  await harness.close(ctx);
});
