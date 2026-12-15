import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

test('one writer owns the learning receipt state', () => {
  const source = readFileSync(new URL('../extension/lib/runtime.ts', import.meta.url), 'utf8');
  assert.equal(source.match(/learningState\.update\(/g)?.length, 1);
});

test('fresh retirements have distinct reasons and store the same v1 flag', async () => {
  const { moveReceipt, receiptOf, pendingReceipt } = await import('../dist/extension/lib/receipt-state.mjs');
  const row = { version: 1, source: { turnId: 'turn' }, receipt: { run_id: 'run' }, expiresAt: 1_000 };
  assert.equal(receiptOf(row).kind, 'pending');
  assert.equal(receiptOf({ ...row, shadow: { state: 'started' } }).kind, 'checkpointed');
  for (const [event, reason] of [
    [{ kind: 'retire', runId: 'run', reason: 'deadline' }, 'deadline'],
    [{ kind: 'invalidate', turn: { id: 'turn' } }, 'invalid-evidence'],
    [{ kind: 'retire', runId: 'run', reason: 'not-continuable' }, 'not-continuable'],
  ]) {
    const moved = moveReceipt(row, event);
    assert.equal(moved.kind, 'retired');
    assert.equal(moved.reason, reason);
    assert.deepEqual(moved.row, { ...row, expired: true });
    assert.equal(receiptOf(JSON.parse(JSON.stringify(moved.row))).reason, 'unrecorded');
  }
  const done = { ...row, submitted: true };
  assert.equal(pendingReceipt(done), false);
  assert.equal(receiptOf({ ...done, expired: true }).kind, 'submitted');
  assert.equal(moveReceipt(row, { kind: 'accept', runId: 'other' }).row, row);
});

test('receipt moves retain raw fields and apply only to the intended receipt', async () => {
  const { moveReceipt, receiptOf } = await import('../dist/extension/lib/receipt-state.mjs');
  const original = { version: 1, source: { turnId: 'turn' }, receipt: { run_id: 'run' }, expiresAt: 1_000, extra: 'keep raw' };
  const checkpoint = { ...original, shadow: { state: 'started', fingerprint: 'fixture' } };
  const rows = [
    ['pending', original],
    ['checkpointed', checkpoint],
    ['submitted', { ...checkpoint, submitted: true }],
    ['retired', { ...checkpoint, expired: true }],
    ['submitted', { ...checkpoint, expired: true, submitted: true }],
  ];
  for (const [kind, raw] of rows) {
    assert.equal(receiptOf(raw).kind, kind);
    assert.equal(receiptOf(raw).row, raw);
    assert.equal(moveReceipt(raw, { kind: 'accept', runId: 'other' }).row, raw);
    assert.equal(moveReceipt(raw, { kind: 'retire', runId: 'other', reason: 'deadline' }).row, raw);
    assert.equal(moveReceipt(raw, { kind: 'checkpoint', saved: { ...checkpoint, receipt: { run_id: 'other' } } }).row, raw);
    assert.equal(moveReceipt(raw, { kind: 'invalidate', turn: { id: 'other' } }).row, raw);
    assert.deepEqual(moveReceipt(raw, { kind: 'accept', runId: 'run' }), { kind: 'submitted', row: { ...raw, submitted: true } });
    const stale = moveReceipt(raw, { kind: 'checkpoint', saved: checkpoint });
    if (kind === 'retired' || kind === 'submitted') assert.equal(stale.row, raw);
    else assert.deepEqual(stale.row, checkpoint);
  }
  const expired = moveReceipt(checkpoint, { kind: 'retire', runId: 'run', reason: 'deadline' });
  assert.equal(expired.row.shadow, checkpoint.shadow);
  assert.deepEqual(expired.row, { ...checkpoint, expired: true });
});
