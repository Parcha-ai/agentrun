// Two independent stores exercise the insertion/read ordering used by writers and deletion. No elapsed lease
// authorizes deletion: a failed remote write remains unresolved until its owner confirms settlement.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { agentWithRevision, storeOn } from './store-helpers.mjs';
import { purgingKey } from '../dist/agent-delete.js';
const api = () => import('../dist/source-sync/io.js');
async function pair(t) {
  const first = await storeOn(t), second = await storeOn(t, { file: first.file, role: 'runner', clock: first.clock });
  await agentWithRevision(first.store); return { store: first.store, other: second.store, clock: first.clock };
}

test('a source I/O receipt is reserved only for its exact process repository; another process sees an unresolved owner', async t => {
  const { store, other } = await pair(t), { sourceIOPrefix, sourceIORepository } = await api();
  const operation = 'auxiliary:reserved-run';
  const owner = sourceIORepository(store, { instanceId: 'fixture-owner' });
  const observer = sourceIORepository(other, { instanceId: 'fixture-observer' });

  assert.deepEqual(await owner.state('agent-1', operation), { kind: 'settled' });
  const receipt = await owner.reserve('agent-1', 'placement', operation);
  const [row] = await other.settings.all({ prefix: sourceIOPrefix('agent-1') });
  assert.equal(row.value.instance, 'fixture-owner');
  assert.deepEqual(await owner.state('agent-1', operation), { kind: 'reserved' });
  await assert.rejects(owner.requireIdle('agent-1'), /source.*write|source.*operation/i);
  assert.deepEqual(await observer.state('agent-1', operation), { kind: 'unresolved' },
    'an owner unknown to this process may still be running in another live replica');
  await assert.rejects(observer.requireIdle('agent-1'), /source.*write|source.*operation/i);

  await receipt.settled();
  assert.deepEqual(await owner.state('agent-1', operation), { kind: 'settled' });
  assert.deepEqual(await observer.state('agent-1', operation), { kind: 'settled' });
});

test('a thrown source write becomes unresolved for its owner and retains the exact row', async t => {
  const { store } = await pair(t), { sourceIOPrefix, sourceIORepository } = await api();
  const owner = sourceIORepository(store, { instanceId: 'fixture-owner' });
  const failure = new Error('fixture unknown remote write outcome');
  const prefix = sourceIOPrefix('agent-1');
  let rows;

  await assert.rejects(owner.with('agent-1', 'snapshot', async () => {
    rows = await store.settings.all({ prefix });
    assert.equal(rows.length, 1);
    assert.deepEqual(await owner.stateByKey(rows[0].key), { kind: 'reserved' });
    throw failure;
  }), actual => actual === failure);
  assert.deepEqual(await owner.stateByKey(rows[0].key), { kind: 'unresolved' });
  await assert.rejects(owner.requireIdle('agent-1'), /source.*write|source.*operation/i);
  assert.deepEqual(await store.settings.all({ prefix }), rows, 'an uncertain result retains its exact receipt');
});

test('a legacy v1 source I/O receipt has an unresolved owner even when its instance text matches this process', async t => {
  const { store } = await pair(t), { sourceIOPrefix, sourceIORepository } = await api();
  const instanceId = 'fixture-current-instance', operation = 'auxiliary:legacy-run';
  const key = sourceIOPrefix('agent-1') + createHash('sha256').update(operation).digest('hex');
  const row = { version: 1, token: 'fixture-legacy-token', instance: instanceId, kind: 'placement', startedAt: 1 };
  await store.settings.put(key, row);

  const repository = sourceIORepository(store, { instanceId });
  assert.deepEqual(await repository.state('agent-1', operation), { kind: 'unresolved' });
  await assert.rejects(repository.requireIdle('agent-1'), /source.*write|source.*operation/i);
  assert.deepEqual(await store.settings.get(key), row);
});

test('external delete and purge both refuse reserved and unresolved source writes', async t => {
  const { store } = await pair(t), { beginSourceIO, sourceIOPrefix, withSourceIO } = await api();
  const { deleteExternalAgent, purgeAgent } = await import('../dist/agent-delete.js');
  await agentWithRevision(store, 'agent-reserved', 'rev-reserved');
  await agentWithRevision(store, 'agent-unresolved', 'rev-unresolved');

  const reserved = await beginSourceIO(store, 'agent-reserved', 'snapshot');
  const uncertain = new Error('fixture uncertain write');
  await assert.rejects(withSourceIO(store, 'agent-unresolved', 'snapshot', async () => { throw uncertain; }), actual => actual === uncertain);

  const cleanup = new Error('deletion reached learning cleanup');
  const host = {
    store,
    refuse: agentId => store.agents.archive(agentId, true),
    deleteLearning: async () => { throw cleanup; },
    waitMs: 10,
    pollMs: 1,
  };
  for (const agentId of ['agent-reserved', 'agent-unresolved']) {
    const prefix = sourceIOPrefix(agentId);
    const rows = await store.settings.all({ prefix });
    assert.equal(rows.length, 1);
    for (const remove of [deleteExternalAgent, purgeAgent]) {
      await assert.rejects(remove(host, agentId), error => error.code === 'agent_not_runnable' && /source operation/.test(error.message));
      assert.deepEqual(await store.settings.all({ prefix }), rows);
      assert.equal((await store.agents.get(agentId))?.purgedAt, null);
    }
  }
  await reserved.settled();
  for (const remove of [deleteExternalAgent, purgeAgent]) {
    await assert.rejects(remove(host, 'agent-reserved'), error => error === cleanup);
  }
});

test('a reserved auxiliary operation has one durable writer across handles, with no timed takeover', async t => {
  const { store, other } = await pair(t), { beginSourceIO, sourceIOPrefix } = await api();
  const first = await beginSourceIO(store, 'agent-1', 'placement', 'auxiliary:reserved-run');
  await assert.rejects(beginSourceIO(other, 'agent-1', 'placement', 'auxiliary:reserved-run'), /source operation is still writing/);
  const later = Date.now() + 86_400_000;
  t.mock.method(Date, 'now', () => later);
  await assert.rejects(beginSourceIO(other, 'agent-1', 'placement', 'auxiliary:reserved-run'), /source operation is still writing/);
  t.mock.restoreAll();
  assert.equal((await store.settings.all({ prefix: sourceIOPrefix('agent-1') })).length, 1);
  await first.settled();
  const second = await beginSourceIO(other, 'agent-1', 'placement', 'auxiliary:reserved-run');
  await assert.rejects(first.settled(), /new owner must resolve/);
  assert.equal((await store.settings.all({ prefix: sourceIOPrefix('agent-1') })).length, 1);
  await second.settled();
});

test('a source writer admitted first prevents deletion until its actual I/O settles', async t => {
  const { store, other } = await pair(t), { beginSourceIO, requireSourceIOIdle } = await api();
  const hold = await beginSourceIO(store, 'agent-1', 'snapshot');
  await other.agents.archive('agent-1', true); await other.settings.put(purgingKey('agent-1'), true);
  await assert.rejects(requireSourceIOIdle(other, 'agent-1'), /source.*write|source.*operation/i);
  await hold.settled(); await requireSourceIOIdle(other, 'agent-1');
});

test('a writer inserted after the deletion mark refuses before invoking any filesystem callback', async t => {
  const { store, other } = await pair(t), { withSourceIO, requireSourceIOIdle, sourceIOPrefix } = await api();
  await other.agents.archive('agent-1', true); await other.settings.put(purgingKey('agent-1'), true);
  await requireSourceIOIdle(other, 'agent-1'); let called = false;
  await assert.rejects(withSourceIO(store, 'agent-1', 'placement', async () => { called = true; }), /active|delet|archiv/i);
  assert.equal(called, false); assert.deepEqual(await other.settings.all({ prefix: sourceIOPrefix('agent-1') }), [], 'a refusal before I/O can release its own receipt');
});

test('deletion between receipt insertion and the writer activity check cannot admit filesystem work', async t => {
  const { store, other } = await pair(t), { withSourceIO, sourceIOPrefix, requireSourceIOIdle } = await api();
  const put = store.settings.putIfAbsent; let inserted = false, called = false;
  store.settings.putIfAbsent = async (...args) => {
    const value = await put(...args); inserted = true;
    await other.settings.put(purgingKey('agent-1'), true);
    await assert.rejects(requireSourceIOIdle(other, 'agent-1'), /source.*write|source.*operation/i);
    return value;
  };
  await assert.rejects(withSourceIO(store, 'agent-1', 'snapshot', async () => { called = true; }));
  assert.equal(inserted, true); assert.equal(called, false);
  assert.deepEqual(await other.settings.all({ prefix: sourceIOPrefix('agent-1') }), []);
});

test('error, cancellation, and a lost owner retain durable receipts without age takeover', async t => {
  const { store, other } = await pair(t), { withSourceIO, beginSourceIO, sourceIOPrefix, requireSourceIOIdle } = await api();
  for (const failure of [new Error('fixture unknown remote write outcome'), new DOMException('fixture cancel', 'AbortError')])
    await assert.rejects(withSourceIO(store, 'agent-1', 'snapshot', async () => { throw failure; }), actual => actual === failure);
  await beginSourceIO(store, 'agent-1', 'placement'); // Simulate process loss: no completion call.
  const rows = await other.settings.all({ prefix: sourceIOPrefix('agent-1') }); assert.equal(rows.length, 3);
  for (const row of rows) await other.settings.put(row.key, { ...row.value, startedAt: 1 });
  await other.agents.archive('agent-1', true);
  await assert.rejects(requireSourceIOIdle(other, 'agent-1'), /source.*write|source.*operation/i);
  assert.equal((await other.settings.all({ prefix: sourceIOPrefix('agent-1') })).length, 3);
});

test('receipts are capacity bounded across handles and exact completion cannot remove a replacement', async t => {
  const { store, other } = await pair(t), { beginSourceIO, sourceIOPrefix, SOURCE_IO_LIMIT } = await api();
  const hold = await beginSourceIO(store, 'agent-1', 'placement'), [row] = await other.settings.all({ prefix: sourceIOPrefix('agent-1') });
  const replacement = { ...row.value, startedAt: row.value.startedAt + 1 }; await other.settings.put(row.key, replacement);
  await assert.rejects(hold.settled(), /changed|receipt/i); assert.deepEqual(await store.settings.get(row.key), replacement);
  await Promise.all(Array.from({ length: SOURCE_IO_LIMIT - 1 }, (_, i) => beginSourceIO(i % 2 ? other : store, 'agent-1', 'snapshot')));
  await assert.rejects(beginSourceIO(store, 'agent-1', 'snapshot'), /unresolved|capacity|source.*operation/i);
  assert.equal((await other.settings.all({ prefix: sourceIOPrefix('agent-1') })).length, SOURCE_IO_LIMIT);
});
