// Appends that queue while a commit is in flight go to the store as one commit, in call order. Eight effects started at
// once each write a start and an end: one commit per record gives the store 16 round trips, and a slow store makes that
// the floor of the whole batch.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { foldSession, openDrive } from '@parcha/agentrun-kernel/kernel';
import { memorySessionStore } from '@parcha/agentrun-kernel/testing';
import { serialWriter } from '@parcha/agentrun-kernel/host';

const COMMIT_MS = 40;

async function slowWriter({ fail, failWith = () => new Error('the store refused the commit'), lostAnswer } = {}) {
  const raw = await memorySessionStore().open('s');
  const commits = [];
  const writer = { key: raw.key, sync: () => raw.sync(), read: () => raw.read(), append: async (records) => {
    commits.push(records.map((r) => r.kind));
    await new Promise((resolve) => setTimeout(resolve, COMMIT_MS));
    if (fail && records.some(fail)) throw failWith();
    await raw.append(records);
    if (lostAnswer && records.some(lostAnswer)) throw new Error('the store wrote the commit and its answer was lost');
  } };
  return { raw, writer: serialWriter(writer), commits };
}

const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const isSubmission = (id) => (r) => r.kind === 'kernel.submission' && r.data.id === id;
const submitted = async (raw) => (await raw.read()).filter((r) => r.kind === 'kernel.submission').map((r) => r.data.id);

/** p1 goes alone; p2 and p3 queue behind it and go as one commit. */
async function inFlightThenTwo(drive, second = () => drive.submit({ id: 'p2', kind: 'prompt', text: 'two' })) {
  const first = drive.submit({ id: 'p1', kind: 'prompt', text: 'one' });
  await pause(COMMIT_MS / 4); // the first commit is in flight
  return Promise.allSettled([first, second(), drive.submit({ id: 'p3', kind: 'prompt', text: 'three' })]);
}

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
  const { raw, writer, commits } = await slowWriter({ fail: isSubmission('p2') });
  const drive = await openDrive({ writer, signal: new AbortController().signal });
  const results = await inFlightThenTwo(drive);
  assert.deepEqual(results.map((r) => r.status), ['fulfilled', 'rejected', 'fulfilled'], 'the neighbour of the refused record is written');
  assert.match(results[1].reason.message, /refused the commit/, 'the refused append gets the store\'s own error');
  assert.deepEqual(commits.map((c) => c.length), [1, 2, 1, 1], 'one shared commit, then one commit per append');
  assert.deepEqual(await submitted(raw), ['p1', 'p3']);
  assert.deepEqual(drive.pending().map((s) => s.id), ['p1', 'p3']);
});

test('a writer that rejects with no reason has refused the commit', async () => {
  const { raw, writer } = await slowWriter({ fail: isSubmission('p2'), failWith: () => undefined });
  const drive = await openDrive({ writer, signal: new AbortController().signal });
  const results = await inFlightThenTwo(drive);
  assert.deepEqual(results.map((r) => r.status), ['fulfilled', 'rejected', 'fulfilled']);
  assert.deepEqual(await submitted(raw), ['p1', 'p3']);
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

test('a shared commit whose answer is lost is written again: its records are in the log twice, and the log folds as the drive does', async () => {
  const { raw, writer, commits } = await slowWriter({ lostAnswer: isSubmission('p3') });
  const drive = await openDrive({ writer, signal: new AbortController().signal });
  const results = await inFlightThenTwo(drive);
  assert.deepEqual(results.map((r) => r.status), ['fulfilled', 'fulfilled', 'rejected'], 'p3 alone is refused again (its answer is lost again)');
  assert.deepEqual(commits.map((c) => c.length), [1, 2, 1, 1]);
  assert.deepEqual(await submitted(raw), ['p1', 'p2', 'p3', 'p2', 'p3']);
  assert.deepEqual(foldSession('s', await raw.read()).submissions.map((s) => s.id), ['p1', 'p2', 'p3'], 'each submission counts once');
});

test('every record kind that shares a commit folds the same written twice in a row', async () => {
  const at = new Date(0).toISOString();
  const log = [
    { kind: 'kernel.submission', data: { id: 'p1', kind: 'prompt', text: 'go', receivedAt: at } },
    { kind: 'kernel.submission', data: { id: 'w', kind: 'withdraw', target: 'p2', receivedAt: at } },
    { kind: 'kernel.start', data: { key: 'a', stepId: 'a#0', name: 'tool.a', replay: 'safe', placed: ['p1'], attempt: 0, startedAt: at } },
    { kind: 'kernel.retry', data: { stepId: 'a#0' } },
    { kind: 'kernel.start', data: { key: 'a', stepId: 'a#1', name: 'tool.a', replay: 'safe', placed: [], attempt: 1, startedAt: at } },
    { kind: 'kernel.end', data: { stepId: 'a#1', status: 'completed', output: 'A' } },
    { kind: 'kernel.start', data: { key: 'b', stepId: 'b#0', name: 'tool.b', replay: 'never', placed: [], attempt: 0, startedAt: at } },
    { kind: 'kernel.end', data: { stepId: 'b#0', status: 'failed', error: { message: 'no' } } },
    { kind: 'kernel.blob', data: { hash: 'h', piece: 0, count: 1, text: 't' } },
  ];
  const once = foldSession('s', log);
  const twice = foldSession('s', log.flatMap((r) => [r, r]));
  assert.deepEqual(twice, once);
});

test('an append of any other record goes as a commit of its own, as before', async () => {
  const { raw, writer, commits } = await slowWriter({ fail: (r) => r.kind === 'x' && r.data === 2 });
  const drive = await openDrive({ writer, signal: new AbortController().signal });
  const store = drive.world.store;
  const first = store.append([{ kind: 'x', data: 1 }]);
  await pause(COMMIT_MS / 4);
  const results = await Promise.allSettled([first, store.append([{ kind: 'x', data: 2 }]), store.append([{ kind: 'x', data: 3 }])]);
  assert.deepEqual(results.map((r) => r.status), ['fulfilled', 'rejected', 'fulfilled']);
  assert.deepEqual(commits.map((c) => c.length), [1, 1, 1]);
  assert.deepEqual((await raw.read()).map((r) => r.data), [1, 3]);
});

test('a halted drive does not write a refused shared commit again', async () => {
  const { raw, writer, commits } = await slowWriter({ fail: isSubmission('p2') });
  const drive = await openDrive({ writer, signal: new AbortController().signal });
  const results = await inFlightThenTwo(drive, () => { const second = drive.submit({ id: 'p2', kind: 'prompt', text: 'two' }); drive.halt(new Error('stopped')); return second; });
  assert.deepEqual(results.map((r) => r.status), ['fulfilled', 'rejected', 'rejected']);
  for (const r of results.slice(1)) assert.equal(r.reason.name, 'Restart', 'the halt, not a neighbour\'s store error');
  assert.deepEqual(commits.map((c) => c.length), [1, 2]);
  assert.deepEqual(await submitted(raw), ['p1']);
});

test('appends queued behind one commit go in groups of at most 64 records and 1 MB of JSON; a larger append goes alone', async () => {
  const { raw, writer, commits } = await slowWriter();
  const drive = await openDrive({ writer, signal: new AbortController().signal });
  const store = drive.world.store;
  const first = drive.submit({ id: 's0', kind: 'prompt', text: 'go' });
  await pause(COMMIT_MS / 4);
  const rest = Array.from({ length: 100 }, (_, i) => drive.submit({ id: `s${i + 1}`, kind: 'prompt', text: 'go' }));
  const big = store.append(Array.from({ length: 70 }, (_, i) => ({ kind: 'kernel.retry', data: { stepId: `none#${i}` } })));
  const wide = Array.from({ length: 3 }, (_, i) => store.append([{ kind: 'kernel.blob', data: { hash: `h${i}`, piece: 0, count: 1, text: 'é'.repeat(200_000) } }]));
  await Promise.all([first, ...rest, big, ...wide]);
  assert.deepEqual(commits.map((c) => c.length), [1, 64, 36, 70, 2, 1], '400 KB of UTF-8 each: two to a commit');
  assert.deepEqual(await submitted(raw), Array.from({ length: 101 }, (_, i) => `s${i}`), 'in call order');
});

test('a shared commit refused by a fence is not written again: every append in it is refused', async () => {
  const sessions = memorySessionStore();
  const raw = await sessions.open('s');
  const commits = [];
  const writer = serialWriter({ key: raw.key, sync: () => raw.sync(), read: () => raw.read(), append: async (records) => { commits.push(records.length); return raw.append(records); } });
  const drive = await openDrive({ writer, signal: new AbortController().signal });
  await sessions.open('s'); // a newer holder takes the session
  const results = await Promise.allSettled([drive.submit({ id: 'p1', kind: 'prompt', text: 'a' }), drive.submit({ id: 'p2', kind: 'prompt', text: 'b' })]);
  assert.deepEqual(results.map((r) => r.status), ['rejected', 'rejected']);
  assert.match(String(results[1].reason?.message), /agentrun-kernel/, 'each caller is told to rebuild the drive');
  assert.deepEqual(commits, [2], 'one commit, not retried');
});
