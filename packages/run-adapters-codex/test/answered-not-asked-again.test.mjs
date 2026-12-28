// Whether the last turn ended is read from its own lines: one whose answer is in the log is not asked again, and one cut off
// goes on, also after an earlier turn was cut off (its end never comes into the log).
import assert from 'node:assert/strict';
import test from 'node:test';
import { foldSession } from '@parcha/agentrun-kernel/kernel';
import { transcriptOf } from '@parcha/agentrun-kernel/process';
import { memorySessionStore } from '@parcha/agentrun-kernel/testing';
import { summarizeRollout } from '../dist/rollout.js';
import { CLASSIC, CODE, lookupBy, skip, until, words, world } from './children-world.mjs';

const lines = (record) => Object.values(record.data?.input?.streams ?? {}).flatMap(({ entries }) => entries.map((one) => String(one.data)));
const has = (what) => (record) => lines(record).some((line) => line.includes(`"${what}"`));
const begun = async (w) => (await w.store.read('s1')).flatMap(lines).filter((line) => line.includes('"task_started"')).length;

const final = (text) => ({ ...words(text), phase: 'final_answer' });

/** A session whose model looks a thing up and then answers, or, `hangs`, does not answer. */
function session(t, model) {
  const state = { hangs: false, answered: 0 };
  const w = world(t, model, async () => (state.hangs ? new Promise(() => {}) : state.answered++ % 2 === 0 ? [lookupBy(model, `look ${w.ran.length + 1}`)] : [words('the answer')]), { subagents: undefined });
  /** `text` sent, and the session lost once its turn is in the log and before any answer. */
  const cut = async (text) => {
    state.hangs = true;
    const [stop, asked, turns] = [new AbortController(), w.bodies.length, await begun(w)];
    const one = await w.open_(stop.signal);
    await one.send(text);
    await until(async () => w.bodies.length === asked + 1 && (await begun(w)) > turns);
    stop.abort();
    await one.turnEnd().catch(() => undefined);
    await one.close();
    state.hangs = false;
  };
  const recovered = async () => {
    const one = await w.open_();
    await one.recover();
    assert.equal((await one.turnEnd()).status, 'completed');
    await one.close();
  };
  return { w, cut, recovered, state };
}

for (const lost of [false, true]) for (const model of [CODE, CLASSIC]) test(`${model}: an answer in the log is not asked for again when the session is lost before the turn's end${lost ? ', nor when it was lost once before the answer' : ''}, and no call of the turn runs again`, { skip, timeout: 60_000 }, async (t) => {
  const { w, cut, recovered } = session(t, model);
  if (lost) {
    await cut('go');
    await recovered();
  } else {
    const a = await w.open_();
    await a.send('go');
    assert.equal((await a.turnEnd()).status, 'completed');
    await a.close();
  }
  assert.deepEqual(w.ran, ['look 1']);
  // The log as a crash leaves it once Codex's end of the turn is in it, and the session's own is not.
  const records = await w.store.read('s1');
  const at = records.findLastIndex(has('task_complete'));
  w.store = memorySessionStore();
  await (await w.store.open('s1')).append(records.slice(0, at + 2));
  const [asked, booked] = [w.asked.length, w.booked.length];
  await recovered();
  assert.deepEqual(w.ran, ['look 1'], 'the call that had ended does not run again');
  assert.deepEqual([w.asked.length, w.booked.length], [asked, booked], 'no request, and nothing booked');
  assert.equal(w.booked.length, w.bodies.length, 'each request sent is booked once');
});

for (const model of [CODE, CLASSIC]) test(`${model}: after a turn that was cut off once and ended, a new one cut off before its answer goes on`, { skip, timeout: 60_000 }, async (t) => {
  const { w, cut, recovered } = session(t, model);
  await cut('go');
  await recovered();
  await cut('and now this');
  const asked = w.asked.length;
  await recovered();
  assert.equal(w.asked.length - asked, 2, 'its call, then its answer');
  assert.deepEqual(w.ran, ['look 1', 'look 2']);
  assert.match(JSON.stringify(w.bodies.at(-1).body.input), /and now this/);
  assert.equal(w.booked.length, w.bodies.length, 'each request sent is booked once');
});

for (const model of [CODE, CLASSIC]) test(`${model}: after a turn that was cut off once, one that a person stopped stays ended`, { skip, timeout: 60_000 }, async (t) => {
  const { w, cut, recovered, state } = session(t, model);
  await cut('go');
  await recovered();
  state.hangs = true;
  const sent = w.bodies.length;
  const a = await w.open_();
  await a.send('and now this');
  await until(() => w.bodies.length > sent);
  await a.interrupt();
  await a.turnEnd().catch(() => undefined);
  await a.close();
  state.hangs = false;
  // As the host ends a turn a person stopped.
  const b = await w.open_();
  await b.settleOpenTurn({ stopped: true });
  await b.close();
  const asked = w.asked.length;
  const c = await w.open_();
  await assert.rejects(c.recover(), /no turn to recover/);
  await new Promise((r) => setTimeout(r, 1_000));
  assert.equal(w.asked.length, asked);
  assert.deepEqual(w.ran, ['look 1']);
  await c.close();
  assert.equal(w.booked.length, w.bodies.length, 'each request sent is booked once');
});

/** The log up to and with the last line `what` names, as a crash leaves it: the lines after it are lost, also those of the same record. */
const upTo = (records, what) => {
  const at = records.findLastIndex(has(what));
  const last = structuredClone(records[at]);
  for (const stream of Object.values(last.data.input.streams)) {
    const end = stream.entries.findLastIndex((one) => String(one.data).includes(`"${what}"`));
    if (end >= 0) stream.entries.length = end + 1;
  }
  // The record after it says that it was written: without that one the log does not count it.
  return [...records.slice(0, at), last, records[at + 1]];
};

for (const model of [CODE, CLASSIC]) test(`${model}: an answer that is whole in the log is not asked for again when the session is lost before Codex's own end of the turn, and the next turn goes on from it`, { skip, timeout: 60_000 }, async (t) => {
  let k = 0;
  const w = world(t, model, async () => [[lookupBy(model, 'look 1')], [final('the answer')], [final('the next answer')]][k++], { subagents: undefined });
  const a = await w.open_();
  await a.send('go');
  assert.equal((await a.turnEnd()).status, 'completed');
  await a.close();
  const records = upTo(await w.store.read('s1'), 'token_usage_record');
  assert.ok(!records.some(has('task_complete')) && records.some(has('final_answer')));
  w.store = memorySessionStore();
  await (await w.store.open('s1')).append(records);
  const b = await w.open_();
  await b.recover();
  assert.equal((await b.turnEnd()).status, 'completed');
  assert.deepEqual([w.bodies.length, w.booked.length, w.ran], [2, 2, ['look 1']], 'no request, nothing booked, no call run');
  const said = transcriptOf(foldSession('s1', await w.store.read('s1'))).filter((one) => one.data.type === 'message' && one.data.role === 'assistant' && one.data.text).map((one) => one.data.text);
  assert.deepEqual(said, ['the answer'], 'the answer is said once');
  await b.send('and now this');
  assert.equal((await b.turnEnd()).status, 'completed');
  await b.close();
  assert.equal(w.bodies.length, 3);
  assert.equal(w.booked.length, 3);
  const { input } = w.bodies[2].body;
  assert.deepEqual(input.filter((item) => item.role === 'assistant').map((item) => item.content[0].text), ['the answer'], 'the model has its answer once');
  assert.match(JSON.stringify(input.at(-1)), /and now this/);
});

test("the last turn's end cut in half is no end", () => {
  const line = (type) => JSON.stringify({ type: 'event_msg', payload: { type, turn_id: 't' } });
  const [start, end] = [line('task_started'), line('task_complete')];
  const half = end.slice(0, end.length / 2);
  for (const [what, lines, idle] of [
    ['no turn', [], true],
    ['begun', [start], false],
    ['ended', [start, end], true],
    ['its end cut in half', [start, half], false],
    ['the one before ended, its own end cut in half', [start, end, start, half], false],
    ['the one before cut off, this one ended', [start, start, end], true],
    ['the one before cut off, its own end cut in half', [start, start, half], false],
  ]) assert.equal(summarizeRollout(lines).idle, idle, what);
});

test("a turn's answer is whole once Codex marked it final and booked its response, with nothing after it", () => {
  const line = (type, payload) => JSON.stringify({ type, payload });
  const start = line('event_msg', { type: 'task_started', turn_id: 't' });
  const answer = (phase) => line('response_item', { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'the answer' }], ...(phase ? { phase } : {}) });
  const booked = line('token_usage_record', { response_id: 'r' });
  const asked = line('response_item', { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'one more' }] });
  const call = line('response_item', { type: 'function_call', name: 'lookup', arguments: '{}', call_id: 'c' });
  const aborted = line('event_msg', { type: 'turn_aborted', turn_id: 't' });
  for (const [what, lines, ended] of [
    ['final and booked', [start, answer('final_answer'), booked], 'the answer'],
    ['not booked yet', [start, answer('final_answer')], undefined],
    ['on its way to more', [start, answer('commentary'), booked], undefined],
    ['of a model that does not say', [start, answer(), booked], undefined],
    ['a call beside it', [start, answer('final_answer'), call, booked], undefined],
    ['a message after it', [start, answer('final_answer'), booked, asked], undefined],
    ['a turn after it', [start, answer('final_answer'), booked, start], undefined],
  ]) {
    const read = summarizeRollout(lines);
    assert.deepEqual([read.idle, read.lastTurn, read.lastAgentMessage], ended === undefined ? [false, undefined, undefined] : [true, 'completed', ended], what);
  }
  const read = summarizeRollout([start, answer('final_answer'), booked, aborted]);
  assert.deepEqual([read.idle, read.lastTurn, read.lastAgentMessage], [true, 'aborted', undefined], 'stopped after it');
});
