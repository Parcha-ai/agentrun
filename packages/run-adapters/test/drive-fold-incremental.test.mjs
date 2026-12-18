// A drive folds each append into its state, not the whole log again: a long session's effect costs the records it
// writes, not every record the session holds (a code-mode script's hundreds of calls each wrote an intent and an end, and
// each write refolded the log, so a call's cost grew with the session). And the state it folds that way is the state a
// fold of the whole log gives.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { foldSession, KERNEL_RECORDS, openDrive } from '@parcha/agentrun-kernel/kernel';
import { memorySessionStore } from '@parcha/agentrun-kernel/testing';

const signal = new AbortController().signal;

/** A session of `n` completed effects, read back as records that count each look at their kind. */
async function longSession(n) {
  const inner = await memorySessionStore().open('run-1');
  const records = [];
  for (let i = 0; i < n; i++) {
    const stepId = `s${i}`;
    records.push({ kind: KERNEL_RECORDS.start, data: { key: `tool:c${i}`, stepId, name: 'tool.read', replay: 'safe', input: { i }, placed: [], attempt: 0, startedAt: new Date(0).toISOString() } });
    records.push({ kind: KERNEL_RECORDS.end, data: { stepId, status: 'completed', output: i } });
  }
  await inner.append(records);
  const looks = { n: 0 };
  const writer = {
    key: inner.key,
    read: async () => (await inner.read()).map((r) => {
      const { kind, ...rest } = r;
      return Object.defineProperty({ ...rest }, 'kind', { enumerable: true, get: () => { looks.n++; return kind; } });
    }),
    append: (written) => inner.append(written),
    sync: () => inner.sync(),
  };
  return { writer, looks, inner };
}

test("an effect in a long session folds the records it writes, not the session's every record again", async () => {
  const { writer, looks } = await longSession(2000);
  const drive = await openDrive({ writer, signal });
  const opened = looks.n;
  assert.ok(opened >= 4000, `the open folds the log once (${opened} looks)`);
  for (let i = 0; i < 5; i++) await drive.effect(`tool:new${i}`, { name: 'tool.write', replay: 'safe', input: { i } }, async () => i);
  const perEffect = (looks.n - opened) / 5;
  assert.ok(perEffect < 50, `an effect looked at ${perEffect} of the session's earlier records`);
  assert.equal(drive.state().effects.get('tool:new4')?.output, 4);
  assert.equal(drive.state().effects.get('tool:c1999')?.output, 1999);
});

test('the state a drive folds append by append is the state one fold of its whole log gives', async () => {
  const { writer, inner } = await longSession(3);
  const drive = await openDrive({ writer, signal });
  await drive.submit({ id: 'p1', kind: 'prompt', text: 'first' });
  await drive.submit({ id: 'w1', kind: 'withdraw', target: 'p1', carry: true });
  await drive.submit({ id: 'p2', kind: 'prompt', text: 'second' });
  await drive.effect('tool:a', { name: 'tool.write', replay: 'never', input: {}, placed: ['p2'] }, async () => 'a');
  await assert.rejects(drive.effect('tool:b', { name: 'tool.write', replay: 'safe', input: {} }, async () => { throw new Error('no'); }));
  const whole = foldSession(inner.key, await inner.read());
  const strip = (s) => JSON.parse(JSON.stringify({ ...s, placed: [...s.placed], withdrawn: [...s.withdrawn], effects: [...s.effects] }));
  assert.deepEqual(strip(drive.state()), strip(whole));
  await drive.refresh();
  assert.deepEqual(strip(drive.state()), strip(whole));
});

test('a record the fold cannot read breaks the drive loudly: that append rejects, and so does every append and refresh after it', async () => {
  const { writer } = await longSession(1);
  const drive = await openDrive({ writer, signal });
  // A kernel.start without its `placed` list: the fold throws on it, partway through the batch, after the writer took it.
  const bad = [{ kind: KERNEL_RECORDS.submission, data: { id: 'p0', kind: 'prompt', text: 'zero', receivedAt: new Date(0).toISOString() } }, { kind: KERNEL_RECORDS.start, data: { key: 'tool:bad', stepId: 'bad#0' } }];
  await assert.rejects(drive.world.store.append(bad), TypeError);
  // On a whole refold the broken record stays in the log, so every later fold throws: the incremental fold must too, not
  // carry on from a half-applied batch.
  await assert.rejects(drive.submit({ id: 'p1', kind: 'prompt', text: 'one' }), TypeError);
  await assert.rejects(drive.effect('tool:next', { name: 'tool.write', replay: 'safe', input: {} }, async () => 'x'), TypeError);
  await assert.rejects(drive.refresh(), TypeError);
});
