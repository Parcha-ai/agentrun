// The notice a restart gives the main thread of its sub-agents, when the session is lost again right after it.
import assert from 'node:assert/strict';
import test from 'node:test';
import { memorySessionStore } from '@parcha/agentrun-kernel/testing';
import { CLASSIC, CODE, ROOT, skip, spawn, until, words, world } from './children-world.mjs';

const lost = async (session, stop) => {
  stop.abort();
  await session.turnEnd().catch(() => undefined);
  await session.close();
};
const streams = (record) => Object.entries(record.data?.input?.streams ?? {});
/** The session with its log cut after the record `last` picks and its outcome, as a crash there leaves it. */
const cutAfter = async (w, last) => {
  const records = await w.store.read('s1');
  const at = records.findLastIndex(last);
  assert.ok(at >= 0, 'the record the log is cut after');
  w.store = memorySessionStore();
  await (await w.store.open('s1')).append(records.slice(0, at + 2));
};
const noticed = (record) => streams(record).some(([name, { entries }]) => name === 'codex.child-turn' && entries.some((one) => one.data.told));
const told = (w) => w.bodies.filter((one) => one.who === ROOT).at(-1).body.input.filter((item) => /interrupted before they finished, and are not running now: \/root\/child_a\./.test(JSON.stringify(item))).length;

/** A session lost while child_a works and the main thread rests, and lost again once the main thread was told of it and before
 *  its next turn is in the log. */
async function lostTwice(t, model, options) {
  const w = {};
  const inner = world(t, model, async (who, k) => (who !== ROOT ? new Promise(() => {}) : k === 0 ? [spawn('child_a')] : k === 1 ? [words('main')] : w.answer()), options);
  w.answer = () => new Promise(() => {});
  const first = new AbortController();
  const a = await inner.open_(first.signal);
  await a.send('go');
  await until(async () => inner.bodies.length === 3 && (await inner.store.read('s1')).some((record) => streams(record).some(([, { entries }]) => entries.some((one) => String(one.data).includes('"task_complete"')))));
  await lost(a, first);
  const second = new AbortController();
  const b = await inner.open_(second.signal);
  await b.recover();
  await until(() => inner.bodies.length === 4);
  assert.equal(told(inner), 1);
  await lost(b, second);
  await cutAfter(inner, noticed);
  return { w: inner, answer: (how) => (w.answer = how), from: inner.asked.length };
}

for (const model of [CODE, CLASSIC]) test(`${model}: a notice no turn has read is read after the next restart, and not given again`, { skip, timeout: 60_000 }, async (t) => {
  const { w, answer, from } = await lostTwice(t, model);
  const booked = w.booked.length;
  answer(() => [words('all done')]);
  const c = await w.open_();
  await c.recover();
  assert.equal((await c.turnEnd()).status, 'completed');
  assert.deepEqual([w.asked.length - from, w.booked.length - booked], [1, 1], 'asked once, booked once');
  assert.equal(told(w), 1, 'told once');
  await c.close();
  // Lost once more, the answer in the log and the turn's end not: it was read, so nothing is asked again.
  await cutAfter(w, (record) => streams(record).some(([, { entries }]) => entries.some((one) => String(one.data).includes('"task_complete"'))));
  const d = await w.open_();
  await d.recover();
  assert.equal((await d.turnEnd()).status, 'completed');
  assert.equal(w.asked.length - from, 1, 'an answered turn is not asked again');
  await d.close();
  assert.equal(w.booked.length, w.bodies.length, 'each request sent is booked once');
});

for (const model of [CODE, CLASSIC]) test(`${model}: a turn that reads the notice and is cut before its answer goes on after the next restart, and is asked no third time`, { skip, timeout: 60_000 }, async (t) => {
  const { w, answer, from } = await lostTwice(t, model);
  const begun = async () => (await w.store.read('s1')).flatMap((record) => streams(record).flatMap(([, { entries }]) => entries)).filter((one) => String(one.data).includes('"task_started"')).length;
  const turns = await begun();
  const third = new AbortController();
  const c = await w.open_(third.signal);
  await c.recover();
  await until(async () => w.asked.length === from + 1 && (await begun()) > turns);
  await lost(c, third);
  answer(() => [words('all done')]);
  const d = await w.open_();
  await d.recover();
  assert.equal((await d.turnEnd()).status, 'completed');
  assert.equal(w.asked.length - from, 2, 'the cut request, and one that goes on');
  assert.equal(told(w), 1, 'told once');
  await d.close();
  await cutAfter(w, (record) => streams(record).some(([, { entries }]) => entries.some((one) => String(one.data).includes('"task_complete"'))));
  const e = await w.open_();
  await e.recover();
  assert.equal((await e.turnEnd()).status, 'completed');
  assert.equal(w.asked.length - from, 2, 'no third time');
  await e.close();
  assert.equal(w.booked.length, w.bodies.length, 'each request sent is booked once');
});

for (const how of ['stopped by a person', 'refused by the host']) test(`a turn that was to read the notice and was ${how} is not opened again by it`, { skip, timeout: 60_000 }, async (t) => {
  let refuse = false;
  const { w, from } = await lostTwice(t, CODE, { admit: async () => { if (refuse) throw new Error('no more may be spent'); } });
  const sent = w.bodies.length;
  refuse = how === 'refused by the host';
  const c = await w.open_();
  await c.recover();
  await until(() => w.asked.length > from);
  if (!refuse) {
    await until(() => w.bodies.length > sent);
    await c.interrupt();
  }
  const { status } = await c.turnEnd();
  assert.notEqual(status, 'completed');
  await c.close();
  const [asked, bodies] = [w.asked.length, w.bodies.length];
  t.diagnostic(`${status}: asked ${asked - from}, sent ${bodies - sent}`);
  if (!refuse) {
    // As the host ends a turn a person stopped.
    const d = await w.open_();
    await d.settleOpenTurn({ stopped: true });
    await d.close();
  }
  const e = await w.open_();
  await assert.rejects(e.recover(), /no turn to recover/);
  await new Promise((r) => setTimeout(r, 1_000));
  assert.deepEqual([w.asked.length, w.bodies.length], [asked, bodies], 'nothing is asked after its end');
  await e.close();
  assert.equal(w.booked.length, w.bodies.length, 'each request sent is booked once');
});
