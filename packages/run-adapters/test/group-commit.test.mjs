// Appends that queue while a commit is in flight go to the store as one commit, in call order. Eight effects started at
// once each write a start and an end: one commit per record gives the store 16 round trips, and a slow store makes that
// the floor of the whole batch.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { foldSession, openDrive } from '@parcha/agentrun-kernel/kernel';
import { memorySessionStore } from '@parcha/agentrun-kernel/testing';
import { serialWriter } from '@parcha/agentrun-kernel/host';

const COMMIT_MS = 40;

async function slowWriter({ fail, lostAnswer } = {}) {
  const raw = await memorySessionStore().open('s');
  const commits = [];
  const writer = { key: raw.key, sync: () => raw.sync(), read: () => raw.read(), append: async (records) => {
    commits.push(records.map((r) => r.kind));
    await new Promise((resolve) => setTimeout(resolve, COMMIT_MS));
    if (fail && records.some(fail)) throw new Error('the store refused the commit');
    await raw.append(records);
    if (lostAnswer && records.some(lostAnswer)) throw new Error('the store wrote the commit and its answer was lost');
  } };
  return { raw, writer: serialWriter(writer), commits };
}

async function inFlightThenTwo(drive) {
  const store = drive.world.store;
  const first = store.append([{ kind: 'x', data: 1 }]);
  await new Promise((resolve) => setTimeout(resolve, COMMIT_MS / 4)); // the first commit is in flight
  return Promise.allSettled([first, store.append([{ kind: 'x', data: 2 }]), store.append([{ kind: 'x', data: 3 }])]);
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

test('a shared commit the store refuses fails every append in it with the store\'s error, and nothing is written again', async () => {
  const { raw, writer, commits } = await slowWriter({ fail: (r) => r.kind === 'x' && r.data === 2 });
  const drive = await openDrive({ writer, signal: new AbortController().signal });
  const results = await inFlightThenTwo(drive);
  assert.deepEqual(results.map((r) => r.status), ['fulfilled', 'rejected', 'rejected'], 'both appends of the refused commit fail');
  assert.equal(results[1].reason, results[2].reason, 'each is told the one error the store gave');
  assert.match(results[1].reason.message, /refused the commit/);
  assert.deepEqual(commits.map((c) => c.length), [1, 2], 'the two queued appends went as one commit, and it was not retried');
  await drive.world.store.append([{ kind: 'x', data: 4 }]);
  assert.deepEqual((await raw.read()).map((r) => r.data), [1, 4]);
});

test('a shared commit whose answer is lost after the store wrote it is not written again: its records are in the log once', async () => {
  const { raw, writer, commits } = await slowWriter({ lostAnswer: (r) => r.kind === 'x' && r.data === 2 });
  const drive = await openDrive({ writer, signal: new AbortController().signal });
  const results = await inFlightThenTwo(drive);
  assert.deepEqual(results.map((r) => r.status), ['fulfilled', 'rejected', 'rejected']);
  assert.deepEqual(commits.map((c) => c.length), [1, 2]);
  assert.deepEqual((await raw.read()).map((r) => r.data), [1, 2, 3], 'no record is duplicated');
});

test('appends queued behind one commit go in groups of at most 64 records; a larger append goes alone', async () => {
  const { raw, writer, commits } = await slowWriter();
  const drive = await openDrive({ writer, signal: new AbortController().signal });
  const store = drive.world.store;
  const first = store.append([{ kind: 'x', data: 0 }]);
  await new Promise((resolve) => setTimeout(resolve, COMMIT_MS / 4));
  const rest = Array.from({ length: 100 }, (_, i) => store.append([{ kind: 'x', data: i + 1 }]));
  const big = store.append(Array.from({ length: 70 }, (_, i) => ({ kind: 'y', data: i })));
  await Promise.all([first, ...rest, big]);
  assert.deepEqual(commits.map((c) => c.length), [1, 64, 36, 70]);
  const log = await raw.read();
  assert.deepEqual(log.filter((r) => r.kind === 'x').map((r) => r.data), Array.from({ length: 101 }, (_, i) => i), 'in call order');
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
