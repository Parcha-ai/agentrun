// The open turn costs the turn, not the session: a code-mode script's every nested call asks where the turn began
// (`openTurn(state).since`), and that rebuilt the whole transcript each time. And its answer is the answer the whole
// transcript gives, in sessions written in order and in ones that are not (a gap in the batches, a batch never
// committed, a batch counted out of position, an `unavailable` after the turn's end, no turn ended yet).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { foldSession, KERNEL_RECORDS, openDrive } from '@parcha/agentrun-kernel/kernel';
import { openTurn, transcriptOf } from '@parcha/agentrun-kernel/process';
import { memorySessionStore } from '@parcha/agentrun-kernel/testing';

const signal = new AbortController().signal;
let step = 0;
const start = (key, name, input = {}, placed = []) => ({ kind: KERNEL_RECORDS.start, data: { key, stepId: `st${++step}`, name, replay: 'safe', input, placed, attempt: 0, startedAt: new Date(0).toISOString() } });
const endOf = (rec, status = 'completed') => ({ kind: KERNEL_RECORDS.end, data: { stepId: rec.data.stepId, status, ...(status === 'completed' ? { output: null } : { error: { message: 'no' } }) } });
const retryOf = (rec) => ({ kind: KERNEL_RECORDS.retry, data: { stepId: rec.data.stepId } });
const say = (text) => ({ data: { type: 'message', role: 'assistant', text } });
const turn = () => ({ data: { type: 'turn', status: 'completed' } });
const batch = (n, entries, other = false) => ({ v: 1, n, streams: { ...(other ? { other: { from: 0, entries: [say('x')] } } : {}), transcript: { from: 0, entries } } });
const committed = (key, name, input, placed) => { const s = start(key, name, input, placed); return [s, endOf(s)]; };

/** `openTurn` as it was: the whole transcript rebuilt, the last `unavailable` searched from the end of the log. */
function reference(state) {
  const transcript = transcriptOf(state);
  const end = transcript.findLast((r) => r.data?.type === 'turn');
  let failed = -1;
  for (let i = state.effectOrder.length - 1; i >= 0; i--) if (state.effectOrder[i].name === 'unavailable') { failed = i; break; }
  const since = Math.max(end?.at ?? -1, failed);
  const after = state.effectOrder.slice(since + 1);
  const placed = after.filter((e) => e.placed.length > 0 && !e.name.startsWith('tool.') && e.name !== 'chaos').flatMap((e) => e.placed);
  const calls = after.filter((e) => e.name.startsWith('tool.'));
  const entries = transcript.filter((r) => (end ? r.seq > end.seq : true) && r.at > failed);
  if (placed.length === 0 && calls.length === 0 && entries.length === 0) return undefined;
  return { since, placed, calls, entries };
}

/** The state, seen through a view that counts each look at an effect (by position in `effectOrder`, or by key). */
function counted(state, looks) {
  const order = new Proxy(state.effectOrder, { get: (t, k, r) => { if (typeof k === 'string' && /^\d+$/.test(k)) looks.n++; return Reflect.get(t, k, r); } });
  const effects = { get: (k) => { looks.n++; return state.effects.get(k); }, has: (k) => state.effects.has(k) };
  return new Proxy(state, { get: (t, k) => (k === 'effectOrder' ? order : k === 'effects' ? effects : t[k]) });
}

async function driveOver(records) {
  const inner = await memorySessionStore().open('run-1');
  if (records.length) await inner.append(records);
  return { drive: await openDrive({ writer: inner, signal }), inner };
}

test("a nested call's turn start in a long session costs the turn, not the session", async () => {
  const records = [];
  for (let n = 0; n < 2000; n++) records.push(...committed(`journal:${n}`, 'journal', batch(n, n === 1990 ? [say(`m${n}`), turn()] : [say(`m${n}`)])));
  const { drive } = await driveOver(records);
  const looks = { n: 0 };
  const view = counted(drive.state(), looks);
  const first = openTurn(view);
  assert.deepEqual(first, reference(drive.state()));
  for (let i = 0; i < 5; i++) {
    await drive.world.store.append([...committed(`tool:c${i}`, 'tool.write', { i }), ...committed(`journal:${2000 + i}`, 'journal', batch(2000 + i, [say(`n${i}`)]))]);
    looks.n = 0;
    const open = openTurn(view);
    assert.ok(looks.n < 100, `finding the open turn looked at ${looks.n} effects`);
    assert.deepEqual(open, reference(drive.state()));
    assert.equal(open.since, records.length / 2 - 10);
  }
});

const cases = {
  'no turn ended yet': () => [...committed('journal:0', 'journal', batch(0, [say('a')])), ...committed('tool:a', 'tool.write')],
  'nothing after the turn': () => [...committed('journal:0', 'journal', batch(0, [say('a'), turn()]))],
  'a gap: journal:1 missing, so journal:2 and its turn do not count': () => [
    ...committed('journal:0', 'journal', batch(0, [say('a'), turn()])), ...committed('tool:a', 'tool.write'), ...committed('journal:2', 'journal', batch(2, [turn(), say('b')]))],
  'a batch never committed cuts the ones after it': () => {
    const s = start('journal:1', 'journal', batch(1, [turn()]));
    return [...committed('journal:0', 'journal', batch(0, [say('a')])), s, ...committed('journal:2', 'journal', batch(2, [turn()])), ...committed('tool:a', 'tool.write')];
  },
  'a batch that failed cuts the ones after it': () => {
    const s = start('journal:1', 'journal', batch(1, [turn()]));
    return [...committed('journal:0', 'journal', batch(0, [say('a')])), s, endOf(s, 'failed'), ...committed('journal:2', 'journal', batch(2, [turn()]))];
  },
  'a journal key that is not a journal batch cuts the count': () => [
    ...committed('journal:0', 'journal', batch(0, [turn()])), ...committed('journal:1', 'other', batch(1, [say('x')])), ...committed('journal:2', 'journal', batch(2, [turn(), say('y')]))],
  'an unavailable after the turn': () => [
    ...committed('journal:0', 'journal', batch(0, [say('a'), turn(), say('b')])), ...committed('unavailable:1', 'unavailable'), ...committed('tool:a', 'tool.write'), ...committed('journal:1', 'journal', batch(1, [say('c')]))],
  'an unavailable before the turn': () => [
    ...committed('unavailable:1', 'unavailable'), ...committed('journal:0', 'journal', batch(0, [say('a'), turn(), say('b')])), ...committed('model:1', 'model', {}, ['p1'])],
  'batches counted out of position, an unavailable between them': () => [
    ...committed('journal:1', 'journal', batch(1, [turn(), say('late')])), ...committed('unavailable:1', 'unavailable'), ...committed('journal:0', 'journal', batch(0, [say('early')])), ...committed('journal:2', 'journal', batch(2, [say('c')]))],
  // journal:2 sits first, below an unavailable that is below the turn's end: its entry is after the end in the
  // transcript, but at or below the last unavailable, so it is not the open turn's.
  'an entry after the end that sits below the last unavailable': () => [
    ...committed('journal:2', 'journal', batch(2, [say('below')])), ...committed('unavailable:1', 'unavailable'), ...committed('journal:0', 'journal', batch(0, [say('a')])), ...committed('journal:1', 'journal', batch(1, [turn()])), ...committed('model:1', 'model', {}, ['p1'])],
  'a released batch run again, offloaded entries, another stream': () => {
    const s = start('journal:0', 'journal', batch(0, [turn()]));
    return [s, retryOf(s), ...committed('journal:0', 'journal', batch(0, [say('a'), { blob: 'ab12', bytes: 3 }, turn(), { blob: 'cd34' }], true)), ...committed('tool:a', 'tool.write')];
  },
};

for (const [name, make] of Object.entries(cases)) test(`the open turn equals the whole transcript's: ${name}`, async () => {
  const records = make();
  assert.deepEqual(openTurn(foldSession('run-1', records)), reference(foldSession('run-1', records)));
  // And grown one record at a time, in place, as a drive's state grows.
  const { drive } = await driveOver([]);
  for (const record of records) {
    await drive.world.store.append([record]);
    assert.deepEqual(openTurn(drive.state()), reference(drive.state()));
  }
});

test('a message that waits behind a turn\'s end is the open turn\'s until the next end; one that was never placed is not', () => {
  const placed = (id) => committed(`place:${id}`, 'place', {}, [id]);
  const waits = { data: { type: 'turn', status: 'completed', waiting: ['b', 'taken back'] } };
  const records = [...placed('a'), ...placed('b'), ...committed('journal:0', 'journal', batch(0, [say('to a'), waits]))];
  const open = () => openTurn(foldSession('run-1', records));
  assert.deepEqual(open(), { since: 2, placed: ['b'], calls: [], entries: [] });
  records.push(...placed('c'));
  assert.deepEqual(open()?.placed, ['b', 'c']);
  records.push(...committed('journal:1', 'journal', batch(1, [say('to b and c'), turn()])));
  assert.equal(open(), undefined);
});

test('the open turn equals the whole transcript\'s in random sessions, grown in place and refolded', async () => {
  let seed = 7;
  const rand = (n) => { seed = (seed * 1103515245 + 12345) % 2 ** 31; return seed % n; };
  for (let session = 0; session < 60; session++) {
    const { drive, inner } = await driveOver([]);
    const open = [];
    let next = 0;
    for (let i = 0; i < 40; i++) {
      const roll = rand(10);
      let written;
      if (roll < 5) {
        const n = rand(4) === 0 ? next + rand(3) : next;
        const entries = Array.from({ length: 1 + rand(3) }, () => (rand(5) === 0 ? turn() : rand(6) === 0 ? { blob: `b${rand(99)}` } : say(`t${rand(99)}`)));
        const s = start(`journal:${n}`, rand(15) === 0 ? 'other' : 'journal', batch(n, entries, rand(4) === 0));
        const fate = rand(8);
        written = fate === 0 ? [s] : fate === 1 ? [s, endOf(s, 'failed')] : [s, endOf(s)];
        if (fate === 0) open.push(s);
        if (n === next) next++;
      } else if (roll < 6 && open.length) {
        written = [retryOf(open.pop())];
      } else if (roll < 7) {
        written = committed(`unavailable:${i}`, 'unavailable');
      } else if (roll < 9) {
        written = committed(`tool:${session}-${i}`, 'tool.write');
      } else {
        written = committed(`model:${i}`, rand(2) ? 'model' : 'chaos', {}, [`p${i}`]);
      }
      await drive.world.store.append(written);
      assert.deepEqual(openTurn(drive.state()), reference(drive.state()), `session ${session}, step ${i}`);
    }
    assert.deepEqual(openTurn(foldSession('run-1', await inner.read())), reference(drive.state()));
    await drive.refresh();
    assert.deepEqual(openTurn(drive.state()), reference(drive.state()));
  }
});
