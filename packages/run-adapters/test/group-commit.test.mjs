// Appends that queue while a commit is in flight go to the store as one commit, in call order. Eight effects started at
// once each write a start and an end: one commit per record gives the store 16 round trips, and a slow store makes that
// the floor of the whole batch.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { foldSession, openDrive } from '@parcha/agentrun-kernel/kernel';
import { memorySessionStore } from '@parcha/agentrun-kernel/testing';
import { serialWriter } from '@parcha/agentrun-kernel/host';

const COMMIT_MS = 40;

async function slowWriter({ fail, lostAnswer, partial, readFails } = {}) {
  const raw = await memorySessionStore().open('s');
  const commits = [];
  let failed = false;
  const writer = { key: raw.key, sync: () => raw.sync(), append: async (records) => {
    commits.push(records.map((r) => r.kind));
    await new Promise((resolve) => setTimeout(resolve, COMMIT_MS));
    if (fail && records.some(fail)) { failed = true; throw new Error('the store refused the commit'); }
    if (partial && records.length > 1 && records.some(partial)) { failed = true; await raw.append(records.slice(0, 1)); throw new Error('the store wrote part of the commit'); }
    await raw.append(records);
    if (lostAnswer && records.some(lostAnswer)) { failed = true; throw new Error('the store wrote the commit and its answer was lost'); }
  }, read: async () => {
    if (readFails && failed) throw new Error('the store cannot be read');
    return raw.read();
  } };
  return { raw, writer: serialWriter(writer), commits };
}

const x = (data) => ({ kind: 'x', data });
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** x 1 goes alone; x 2 and x 3 queue behind it and go as one commit. */
async function inFlightThenTwo(drive, second = () => drive.world.store.append([x(2)])) {
  const first = drive.world.store.append([x(1)]);
  await pause(COMMIT_MS / 4); // the first commit is in flight
  return Promise.allSettled([first, second(), drive.world.store.append([x(3)])]);
}

const data = async (raw) => (await raw.read()).filter((r) => r.kind === 'x').map((r) => r.data);

test('effects started together share commits: fewer store commits than records, and the log keeps each effect start before its end', async () => {
  const { raw, writer, commits } = await slowWriter();
  const drive = await openDrive({ writer, signal: new AbortController().signal });
  const outputs = await Promise.all(Array.from({ length: 8 }, (_, i) => drive.effect(`tool:r${i}`, { name: 'tool.read', replay: 'safe' }, async () => `out${i}`)));
  assert.deepEqual(outputs, Array.from({ length: 8 }, (_, i) => `out${i}`));
  const records = commits.flat();
  assert.equal(records.length, 16, 'every start and end is written once');
  assert.ok(commits.length <= 4, `16 records went to the store in ${commits.length} commits (one per record is 16)`);
  const log = await raw.read();
  const folded = foldSession('s', log);
  for (let i = 0; i < 8; i += 1) assert.equal(folded.effects.get(`tool:r${i}`).status, 'completed');
  const at = (kind, key) => log.findIndex((r) => r.kind === kind && String(r.data.stepId ?? r.data.key).startsWith(key));
  for (let i = 0; i < 8; i += 1) assert.ok(at('kernel.start', `tool:r${i}`) < at('kernel.end', `tool:r${i}#`), `r${i}: start before end`);
  assert.deepEqual(drive.state().effects.get('tool:r7').output, 'out7', 'the drive folds the shared commit');
});

test('a shared commit the store refuses is written again one append at a time: only the append whose own records are refused fails', async () => {
  const { raw, writer, commits } = await slowWriter({ fail: (r) => r.kind === 'x' && r.data === 2 });
  const drive = await openDrive({ writer, signal: new AbortController().signal });
  const results = await inFlightThenTwo(drive);
  assert.deepEqual(results.map((r) => r.status), ['fulfilled', 'rejected', 'fulfilled'], 'the neighbour of the refused record is written');
  assert.match(results[1].reason.message, /refused the commit/, 'the refused append gets the store\'s own error');
  assert.deepEqual(commits.map((c) => c.length), [1, 2, 1, 1], 'one shared commit, read back as not written, then one commit per append');
  await drive.world.store.append([x(4)]);
  assert.deepEqual(await data(raw), [1, 3, 4]);
});

test('an effect whose end shares a commit with a refused end still records its outcome', async () => {
  const { raw, writer, commits } = await slowWriter({ fail: (r) => r.kind === 'kernel.end' && r.data.output === 'bad' });
  const drive = await openDrive({ writer, signal: new AbortController().signal });
  // The first end goes alone while the next two queue behind it and share a commit.
  const results = await Promise.allSettled([
    drive.effect('tool:first', { name: 'tool.first', replay: 'never' }, async () => 'first'),
    drive.effect('tool:other', { name: 'tool.other', replay: 'never' }, async () => 'bad'),
    drive.effect('tool:paid', { name: 'tool.paid', replay: 'never' }, async () => 'good'),
  ]);
  assert.equal(results[2].status, 'fulfilled');
  assert.equal(results[2].value, 'good');
  assert.ok(commits.some((c) => c.filter((k) => k === 'kernel.end').length === 2), 'both ends went in one commit first');
  const folded = foldSession('s', await raw.read());
  assert.equal(folded.effects.get('tool:paid').status, 'completed', 'the paid call\'s outcome is in the log, not lost to its neighbour');
});

test('a shared commit whose answer is lost after the store wrote it succeeds for every append in it, and the drive holds what the store holds', async () => {
  const { raw, writer, commits } = await slowWriter({ lostAnswer: (r) => r.kind === 'x' && r.data === 3 });
  const drive = await openDrive({ writer, signal: new AbortController().signal });
  const results = await inFlightThenTwo(drive, () => drive.submit({ id: 'p1', kind: 'prompt', text: 'go' }));
  assert.deepEqual(results.map((r) => r.status), ['fulfilled', 'fulfilled', 'fulfilled']);
  assert.deepEqual(commits.map((c) => c.length), [1, 2], 'read back as written: not written again');
  assert.deepEqual(drive.pending().map((s) => s.id), ['p1'], 'the drive folds the submission the store holds');
  await drive.world.store.append([x(4)]);
  assert.deepEqual(await data(raw), [1, 3, 4], 'no record is duplicated');
});

test('a refused commit the store holds part of, or that cannot be read back, restarts the drive: nothing is written again', async () => {
  for (const options of [{ partial: (r) => r.kind === 'x' && r.data === 2 }, { fail: (r) => r.kind === 'x' && r.data === 2, readFails: true }]) {
    const { writer, commits } = await slowWriter(options);
    const drive = await openDrive({ writer, signal: new AbortController().signal });
    const results = await inFlightThenTwo(drive);
    assert.deepEqual(results.map((r) => r.status), ['fulfilled', 'rejected', 'rejected']);
    for (const r of results.slice(1)) assert.equal(r.reason.name, 'Restart', 'each caller is told to rebuild from the store');
    assert.deepEqual(commits.map((c) => c.length), [1, 2]);
  }
});

test('a halted drive does not write a refused commit again', async () => {
  const { raw, writer, commits } = await slowWriter({ fail: (r) => r.kind === 'x' && r.data === 2 });
  const drive = await openDrive({ writer, signal: new AbortController().signal });
  const results = await inFlightThenTwo(drive, () => { const second = drive.world.store.append([x(2)]); drive.halt(new Error('stopped')); return second; });
  assert.deepEqual(results.map((r) => r.status), ['fulfilled', 'rejected', 'rejected']);
  assert.deepEqual(commits.map((c) => c.length), [1, 2]);
  assert.deepEqual(await data(raw), [1]);
});

test('appends queued behind one commit go in groups of at most 64 records and about 1 MB; a larger append goes alone', async () => {
  const { raw, writer, commits } = await slowWriter();
  const drive = await openDrive({ writer, signal: new AbortController().signal });
  const store = drive.world.store;
  const first = store.append([x(0)]);
  await pause(COMMIT_MS / 4);
  const rest = Array.from({ length: 100 }, (_, i) => store.append([x(i + 1)]));
  const big = store.append(Array.from({ length: 70 }, (_, i) => ({ kind: 'y', data: i })));
  const wide = Array.from({ length: 3 }, (_, i) => store.append([{ kind: 'z', data: String(i).repeat(400_000) }]));
  await Promise.all([first, ...rest, big, ...wide]);
  assert.deepEqual(commits.map((c) => c.length), [1, 64, 36, 70, 2, 1], '400 KB records go two to a commit');
  assert.deepEqual(await data(raw), Array.from({ length: 101 }, (_, i) => i), 'in call order');
});

test('a shared commit refused by a fence is not written again: every append in it is refused', async () => {
  const sessions = memorySessionStore();
  const raw = await sessions.open('s');
  const commits = [];
  const writer = serialWriter({ key: raw.key, sync: () => raw.sync(), read: () => raw.read(), append: async (records) => { commits.push(records.length); return raw.append(records); } });
  const drive = await openDrive({ writer, signal: new AbortController().signal });
  await sessions.open('s'); // a newer holder takes the session
  const results = await Promise.allSettled([drive.world.store.append([{ kind: 'x', data: 1 }]), drive.world.store.append([{ kind: 'x', data: 2 }])]);
  assert.deepEqual(results.map((r) => r.status), ['rejected', 'rejected']);
  assert.match(String(results[1].reason?.message), /agentrun-kernel/, 'each caller is told to rebuild the drive');
  assert.deepEqual(commits, [2], 'one commit, not retried');
});
