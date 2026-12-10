// K11: a drive opened on a session's writer after another drive was halted must fold what the halted drive wrote last.
// The adapter opens every drive on one serialized writer (src/host/serial.ts), so the new drive's first read waits for the
// halted drive's queued write. (The probe is shaped on an adapter's reopen after an interrupt.)
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { foldSession, openDrive } from '@parcha/agentrun-kernel/kernel';
import { memorySessionStore } from '@parcha/agentrun-kernel/testing';
import { serialWriter } from '@parcha/agentrun-kernel/host';

/** A session writer whose first outcome append is held until the test releases it. */
async function holdingWriter() {
  const raw = await memorySessionStore().open('s');
  let release;
  let held = false;
  const writer = { key: raw.key, sync: () => raw.sync(), read: () => raw.read(), append: async (records) => {
    if (!held && records.some((r) => r.kind === 'kernel.end')) { held = true; await new Promise((resolve) => { release = resolve; }); }
    return raw.append(records);
  } };
  return { raw, writer, isHeld: () => held, release: () => release() };
}

test('K11: a drive reopened on the serialized writer after a halt folds the halted drive\'s last outcome: a never effect that ran stays completed', async () => {
  const { raw, writer, isHeld, release } = await holdingWriter();
  const serial = serialWriter(writer);
  const a = await openDrive({ writer: serial, signal: new AbortController().signal });
  const done = a.effect('tool:c1', { name: 'tool.pay', replay: 'never' }, async () => 'paid').catch((e) => e);
  while (!isHeld()) await new Promise((resolve) => setTimeout(resolve, 1));
  a.halt(new Error('interrupted'));
  const opening = openDrive({ writer: serial, signal: new AbortController().signal });
  release();
  const b = await opening;
  await done;
  const fresh = foldSession('s', await raw.read()).effects.get('tool:c1');
  assert.equal(fresh.status, 'completed', `the tool ran and paid, but the log says ${fresh.status}`);
  assert.deepEqual([b.state().effects.get('tool:c1').status, b.state().effects.get('tool:c1').output], ['completed', 'paid'], 'the reopened drive folds it completed');
});

test('a serialized writer runs reads and appends in call order, and a failed one does not stall the next', async () => {
  const order = [];
  let fail = true;
  const raw = await memorySessionStore().open('s');
  const serial = serialWriter({ key: raw.key, sync: () => raw.sync(), read: async () => { order.push('read'); return raw.read(); }, append: async (records) => { order.push('append'); if (fail) { fail = false; throw new Error('the disk is full'); } return raw.append(records); } });
  const results = await Promise.allSettled([serial.append([{ kind: 'x', data: 1 }]), serial.read(), serial.append([{ kind: 'x', data: 2 }]), serial.read()]);
  assert.deepEqual(order, ['append', 'read', 'append', 'read']);
  assert.deepEqual(results.map((r) => r.status), ['rejected', 'fulfilled', 'fulfilled', 'fulfilled']);
  assert.deepEqual(results[3].value.map((r) => r.data), [2]);
});

/** A writer whose every append is one commit, counted, each taking `ms`: what a store round trip costs a drive. */
async function countingWriter(ms = 20, failWhen = () => false) {
  const raw = await memorySessionStore().open('s');
  const commits = [];
  const writer = { key: raw.key, sync: () => raw.sync(), read: () => raw.read(), append: async (records) => {
    commits.push(records.map((r) => r.data));
    await new Promise((resolve) => setTimeout(resolve, ms));
    if (failWhen(records)) throw new Error('store refused');
    return raw.append(records);
  } };
  return { raw, writer, commits };
}

test('appends that arrive together are one commit: concurrent calls share a round trip, their records kept in call order', async () => {
  const { raw, writer, commits } = await countingWriter();
  const serial = serialWriter(writer);
  // Eight calls of a script's fan-out each append their record at once (agentrun#5500 runs them concurrently).
  await Promise.all(Array.from({ length: 8 }, (_, i) => serial.append([{ kind: 'x', data: i }])));
  assert.ok(commits.length <= 2, `one commit per batch, not one per call: ${JSON.stringify(commits)}`);
  assert.deepEqual((await raw.read()).map((r) => r.data), [0, 1, 2, 3, 4, 5, 6, 7]);
});

test('a read between appends keeps call order: no append made after it joins a commit before it', async () => {
  const { writer } = await countingWriter(5);
  const serial = serialWriter(writer);
  const [, seen] = await Promise.all([serial.append([{ kind: 'x', data: 'a' }]), serial.read(), serial.append([{ kind: 'x', data: 'b' }])]);
  assert.deepEqual(seen.map((r) => r.data), ['a']);
});

test('a batch the store refuses is retried one caller at a time: each caller gets its own outcome, as before', async () => {
  const { raw, writer } = await countingWriter(5, (records) => records.some((r) => r.data === 'bad'));
  const serial = serialWriter(writer);
  const results = await Promise.allSettled([serial.append([{ kind: 'x', data: 'ok1' }]), serial.append([{ kind: 'x', data: 'bad' }]), serial.append([{ kind: 'x', data: 'ok2' }])]);
  assert.deepEqual(results.map((r) => r.status), ['fulfilled', 'rejected', 'fulfilled']);
  assert.deepEqual((await raw.read()).map((r) => r.data), ['ok1', 'ok2']);
});
