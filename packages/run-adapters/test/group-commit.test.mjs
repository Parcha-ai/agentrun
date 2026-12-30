// Appends that queue while a commit is in flight go to the store as one commit, in call order. Eight effects started at
// once each write a start and an end: one commit per record gives the store 16 round trips, and a slow store makes that
// the floor of the whole batch.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { foldSession, openDrive } from '@parcha/agentrun-kernel/kernel';
import { NativeJournal } from '@parcha/agentrun-kernel/process';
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

test('a shared commit the store refuses is written again one append at a time: the refused append fails with the store\'s error, and the drive goes stale', async () => {
  const { raw, writer, commits } = await slowWriter({ fail: isSubmission('p2') });
  const drive = await openDrive({ writer, signal: new AbortController().signal });
  const results = await inFlightThenTwo(drive);
  assert.deepEqual(results.map((r) => r.status), ['fulfilled', 'rejected', 'rejected']);
  assert.match(results[1].reason.message, /refused the commit/, 'the refused append gets the store\'s own error');
  assert.equal(results[2].reason.name, 'Restart', 'a neighbour that is not an outcome waits for the rebuild: the store may hold p2');
  assert.deepEqual(commits.map((c) => c.length), [1, 2, 1], 'one shared commit, then p2 alone');
  assert.deepEqual(await submitted(raw), ['p1']);
});

test('a writer that rejects with no reason has refused the commit', async () => {
  const { raw, writer } = await slowWriter({ fail: isSubmission('p2'), failWith: () => undefined });
  const drive = await openDrive({ writer, signal: new AbortController().signal });
  const results = await inFlightThenTwo(drive);
  assert.deepEqual(results.map((r) => r.status), ['fulfilled', 'rejected', 'rejected']);
  assert.equal(results[1].reason, undefined, 'the writer\'s own (empty) reason');
  assert.deepEqual(await submitted(raw), ['p1']);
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

test('a withdraw lost from a shared commit the store holds: the start that places its target does not run, and the drive is rebuilt', async () => {
  const raw = await memorySessionStore().open('s');
  const commits = [];
  let withdrawWrites = 0;
  const writer = serialWriter({ key: raw.key, sync: () => raw.sync(), read: () => raw.read(), append: async (records) => {
    commits.push(records.map((r) => r.kind));
    await pause(COMMIT_MS);
    if (records.some(isSubmission('w'))) {
      withdrawWrites += 1;
      if (withdrawWrites === 1) { await raw.append(records); throw new Error('the store wrote the commit and its answer was lost'); }
      throw new Error('the store refused the withdraw');
    }
    await raw.append(records);
  } });
  const drive = await openDrive({ writer, signal: new AbortController().signal });
  await drive.submit({ id: 'p1', kind: 'prompt', text: 'go' });
  const first = drive.submit({ id: 'p0', kind: 'prompt', text: 'earlier' });
  await pause(COMMIT_MS / 4); // the first commit is in flight; the withdraw and the start share the next
  let ran = false;
  const results = await Promise.allSettled([
    first,
    drive.submit({ id: 'w', kind: 'withdraw', target: 'p1' }),
    drive.effect('send', { name: 'model.send', replay: 'never', placed: ['p1'] }, async () => { ran = true; return 'sent'; }),
  ]);
  assert.deepEqual(results.map((r) => r.status), ['fulfilled', 'rejected', 'rejected']);
  assert.equal(results[2].reason.name, 'Restart', 'the start gets Restart, not a place in a state that lacks the withdraw');
  assert.equal(ran, false, 'nothing runs on the withdrawn input');
  assert.ok(commits.some((c) => c.includes('kernel.submission') && c.includes('kernel.start')), 'the withdraw and the start shared a commit');
  assert.ok(foldSession('s', await raw.read()).withdrawn.has('p1'), 'the store holds the withdraw');
  const later = await Promise.allSettled([drive.submit({ id: 'p9', kind: 'prompt', text: 'later' })]);
  assert.equal(later[0].reason?.name, 'Restart', 'the stale drive decides nothing more');
  assert.equal((await raw.read()).some(isSubmission('p9')), false);
});

test('a stale drive still writes outcomes: an end after a refused neighbour lands', async () => {
  const { raw, writer } = await slowWriter({ fail: (r) => r.kind === 'kernel.end' && r.data.output === 'bad' });
  const drive = await openDrive({ writer, signal: new AbortController().signal });
  const results = await Promise.allSettled([
    drive.effect('tool:first', { name: 'tool.first', replay: 'safe' }, async () => 'first'),
    drive.effect('tool:other', { name: 'tool.other', replay: 'safe' }, async () => 'bad'),
    drive.effect('tool:paid', { name: 'tool.paid', replay: 'safe' }, async () => 'good'),
  ]);
  assert.equal(results[2].status, 'fulfilled');
  const after = await Promise.allSettled([drive.effect('tool:next', { name: 'tool.next', replay: 'safe' }, async () => 'next')]);
  assert.equal(after[0].reason?.name, 'Restart', 'a new start waits for the rebuild');
  assert.equal(foldSession('s', await raw.read()).effects.get('tool:paid').status, 'completed');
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

for (const [mode, name] of [
  ['live', 'a checkpoint commits apart from ordinary appends queued behind the writer'],
  ['owner', 'owner abort drops checkpoint history held behind the writer'],
  ['expired', 'an expired checkpoint writes no history after the writer unblocks'],
]) {
  test(name, async (t) => {
    const sessions = memorySessionStore();
    const raw = await sessions.open('s');
    const entered = Promise.withResolvers();
    const release = Promise.withResolvers();
    const commits = [];
    const writer = { ...raw, async append(rows) {
      commits.push(rows.map((r) => r.kind));
      if (commits.length === 1) {
        entered.resolve();
        await release.promise;
      }
      await raw.append(rows);
    } };
    const owner = new AbortController();
    const drive = await openDrive({ writer, signal: owner.signal });
    const first = drive.submit({ id: 'first', kind: 'prompt', text: 'first' });
    await entered.promise;
    const next = drive.submit({ id: 'next', kind: 'prompt', text: 'next' });
    const closed = new Error('closed');
    drive.halt(closed);
    const journal = new NativeJournal(drive, { inlineMaxBytes: 16 });
    const checkpoint = { signal: new AbortController().signal, deadline: Date.now() + 3_000 };
    const tail = 'OpenCode history written once';
    journal.checkpointOnClose(checkpoint);
    journal.append('history', tail);
    const flushed = Promise.allSettled([journal.flush()]);
    await new Promise(setImmediate);
    if (mode === 'owner') owner.abort(new Error('owner fenced'));
    if (mode === 'expired') t.mock.method(Date, 'now', () => checkpoint.deadline);
    release.resolve();
    await first;
    await next;
    const [result] = await flushed;
    if (mode !== 'live') {
      assert.equal(result.status, 'rejected');
      assert.match(String(result.reason), mode === 'expired' ? /checkpoint expired/ : /fenced/);
      assert.deepEqual((await raw.read()).map((row) => row.kind), ['kernel.submission', 'kernel.submission']);
      assert.deepEqual(commits, [['kernel.submission'], ['kernel.submission']]);
      return;
    }
    assert.deepEqual(result, { status: 'fulfilled', value: undefined });
    assert.deepEqual(commits, [['kernel.submission'], ['kernel.submission'], ['kernel.blob'], ['kernel.start'], ['kernel.end']]);
    assert.deepEqual((await journal.read('history')).map((row) => row.data), [tail]);
    await assert.rejects(drive.effect('tool:late', { name: 'tool.late', replay: 'safe', input: null }, async () => assert.fail('closed tool ran')), closed);
  });
}

/** A journal with one batch at the store and one queued behind it, both there as the drive is halted. */
async function haltedMidWrite(options) {
  const sessions = memorySessionStore();
  const raw = await sessions.open('s');
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  let first = true;
  const writer = { ...raw, async append(rows) {
    if (first) {
      first = false;
      entered.resolve();
      await release.promise;
    }
    await raw.append(rows);
  } };
  const drive = await openDrive({ writer, signal: new AbortController().signal });
  const journal = new NativeJournal(drive, options);
  journal.append('history', 'at the store');
  await entered.promise;
  journal.append('history', 'queued behind it');
  const waits = assert.rejects(journal.flush(), { message: 'stopped' });
  drive.halt(new Error('stopped'));
  release.resolve();
  await waits;
  const kept = async () => {
    const reader = await openDrive({ writer: { ...raw, append: async () => assert.fail('a read writes nothing') }, signal: new AbortController().signal });
    return (await new NativeJournal(reader).read('history')).map((row) => row.data);
  };
  return { sessions, journal, kept };
}

test('what a halt finds queued behind a write is kept by the close checkpoint, with what comes after it, in order, once', async () => {
  const { journal, kept } = await haltedMidWrite();
  journal.append('history', 'after the halt');
  await assert.rejects(journal.flush(), { message: 'stopped' });
  journal.checkpointOnClose({ signal: new AbortController().signal, deadline: Date.now() + 3_000 });
  assert.equal(journal.poisoned, undefined);
  journal.append('history', 'the last line');
  await journal.flush();
  assert.deepEqual(await kept(), ['at the store', 'queued behind it', 'after the halt', 'the last line']);
});

test('what a halt finds queued is cut as every record is, though it is written late', async () => {
  const { journal, kept } = await haltedMidWrite({ cut: (data) => data.replace('behind', '[cut]') });
  journal.checkpointOnClose({ signal: new AbortController().signal, deadline: Date.now() + 3_000 });
  await journal.flush();
  assert.deepEqual(await kept(), ['at the store', 'queued [cut] it']);
});

test('a record a halt finds on its way to the blob stream is kept by the close checkpoint, its blob written once', async () => {
  const { sessions, journal, kept } = await haltedMidWrite({ inlineMaxBytes: 16 });
  journal.append('history', 'after the halt, and too long to be kept inline');
  journal.checkpointOnClose({ signal: new AbortController().signal, deadline: Date.now() + 3_000 });
  await journal.flush();
  assert.deepEqual(await kept(), ['at the store', 'queued behind it', 'after the halt, and too long to be kept inline']);
  const blobs = (await (await sessions.open('s')).read()).filter((row) => row.kind === 'kernel.blob').map((row) => row.data.hash);
  assert.equal(blobs.length, new Set(blobs).size, 'each blob once');
  assert.ok(blobs.length >= 2);
});

for (const [name, close, refusal] of [
  ['the session has a newer owner', async ({ sessions, journal }) => (await sessions.open('s'), journal.checkpointOnClose({ signal: new AbortController().signal, deadline: Date.now() + 3_000 })), { name: 'Restart' }],
  ['the close checkpoint is over', async ({ journal }) => journal.checkpointOnClose({ signal: new AbortController().signal, deadline: Date.now() }), /checkpoint expired/],
]) {
  test(`what a halt finds queued is never written once ${name}`, async () => {
    const halted = await haltedMidWrite();
    await close(halted);
    await assert.rejects(halted.journal.flush(), refusal);
    assert.equal(halted.journal.append('history', 'after the refusal'), false);
    assert.deepEqual(await halted.kept(), ['at the store']);
  });
}

test('with no close checkpoint, what a halt finds queued stays unwritten and every flush says the halt', async () => {
  const { journal, kept } = await haltedMidWrite();
  assert.equal(journal.poisoned?.message, 'stopped');
  journal.append('history', 'after the halt');
  await assert.rejects(journal.flush(), { message: 'stopped' });
  assert.deepEqual(await kept(), ['at the store']);
});

test('a new writer fences a close checkpoint', async () => {
  const sessions = memorySessionStore();
  const writer = await sessions.open('s');
  const owner = new AbortController();
  const drive = await openDrive({ writer, signal: owner.signal });
  const current = await sessions.open('s');
  drive.halt(new Error('closed'));
  const journal = new NativeJournal(drive);
  journal.checkpointOnClose({ signal: owner.signal, deadline: Date.now() + 3_000 });
  journal.append('history', 'checkpoint');
  await assert.rejects(journal.flush(), { name: 'Restart' });
  assert.deepEqual(await current.read(), []);
});
