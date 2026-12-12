// Exercise the durable side of a session independently of the harness.
// The in-flight getter belongs to the adapter. A reopen has only the log.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { KERNEL_RECORDS, openDrive, pendingSubmissions, Restart } from '@parcha/agentrun-kernel/kernel';
import { placeSubmissions, recoveryNote, settleTurn } from '@parcha/agentrun-kernel/process';
import { memorySessionStore } from '@parcha/agentrun-kernel/testing';
import { holdAppend, journal } from './session-state-support.mjs';

const prompt = { id: 'p1', kind: 'prompt', text: 'one', receivedAt: new Date(0) };
const key = 'step:turn';

test('a prompt held before placement is pending until the intent commits', async (t) => {
  const inner = await memorySessionStore().open(key);
  const { writer, blocked, release } = holdAppend(t, inner, (r) =>
    r.kind === KERNEL_RECORDS.start && r.data.placed.includes('p1'));
  const drive = await openDrive({ writer, signal: new AbortController().signal });
  await drive.submit(prompt);
  const placing = placeSubmissions(drive, pendingSubmissions(drive.state()));
  await blocked(placing);
  assert.deepEqual(await journal(inner), {
    prompts: ['one'], placed: [], pending: ['one'], turns: [], recovery: false,
  });
  release();
  await placing;
  assert.deepEqual(await journal(inner), {
    prompts: ['one'], placed: ['one'], pending: [], turns: [], recovery: true,
  });
  assert.deepEqual(recoveryNote(drive.state()).turn.placed, ['p1']);
});

test('settling a pending prompt withdraws it and carries its words once across reopen', async () => {
  const store = memorySessionStore();
  const first = await openDrive({ writer: await store.open(key), signal: new AbortController().signal });
  await first.submit(prompt);
  await settleTurn(first);

  const writer = await store.open(key);
  const next = await openDrive({ writer, signal: new AbortController().signal });
  assert.deepEqual(await journal(writer), {
    prompts: ['one'], placed: [], pending: [], turns: ['interrupted'], recovery: false,
  });
  assert.deepEqual([...next.state().withdrawn], ['p1']);
  await next.submit({ ...prompt, id: 'p2', text: 'two' });
  await next.submit({ ...prompt, id: 'p3', text: 'three' });
  assert.deepEqual(pendingSubmissions(next.state()).map((s) => [s.id, s.text]), [
    ['p2', 'one\n\n(The message above was stopped before any work on it began.)\n\ntwo'],
    ['p3', 'three'],
  ]);
});

test('reopening a placed turn reuses its placement and settles one transcript turn', async () => {
  const store = memorySessionStore();
  const first = await openDrive({ writer: await store.open(key), signal: new AbortController().signal });
  await first.submit(prompt);
  await placeSubmissions(first, pendingSubmissions(first.state()));

  const writer = await store.open(key);
  const resumed = await openDrive({ writer, signal: new AbortController().signal });
  const note = recoveryNote(resumed.state());
  assert.deepEqual(note.turn.placed, ['p1']);
  assert.deepEqual(note.pending, []);
  await settleTurn(resumed);
  assert.deepEqual(await journal(writer), {
    prompts: ['one'], placed: ['one'], pending: [], turns: ['interrupted'], recovery: false,
  });
  const reopened = await openDrive({ writer: await store.open(key), signal: new AbortController().signal });
  assert.equal(recoveryNote(reopened.state()), undefined);
  assert.deepEqual(pendingSubmissions(reopened.state()), []);
});

test('an old drive finishing a placement after reopen cannot displace the new owner', async (t) => {
  const store = memorySessionStore();
  const first = await store.open(key);
  const held = holdAppend(t, first, (r) => r.kind === KERNEL_RECORDS.start);
  const old = await openDrive({ writer: held.writer, signal: new AbortController().signal });
  await old.submit(prompt);
  const stale = placeSubmissions(old, pendingSubmissions(old.state()));
  await held.blocked(stale);

  const writer = await store.open(key);
  const current = await openDrive({ writer, signal: new AbortController().signal });
  await placeSubmissions(current, pendingSubmissions(current.state()));
  held.release();
  await assert.rejects(stale, Restart);
  assert.deepEqual(await journal(writer), {
    prompts: ['one'], placed: ['one'], pending: [], turns: [], recovery: true,
  });
  assert.deepEqual(current.state().effectOrder.map((e) => [e.key, e.status]), [['place:p1', 'completed']]);
});
