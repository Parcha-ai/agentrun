// A sub-agent given work counts from the main thread's word on it, before its own turn starts: the session's turn waits for
// it, for a bounded time. The actual pinned Codex, its model a scripted fetch; what it says of a sub-agent is held back here.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { memorySessionStore } from '@parcha/agentrun-kernel/testing';
import { AppServer } from '../dist/app-server.js';
import { agent, CLASSIC, CODE, lookupBy, ROOT, skip, spawn, until, words, world } from './children-world.mjs';

/** Holds back what Codex says of the sub-agents' own threads while `on`, from its next app-server on. */
const late = { on: false, held: [], order: [] };
const read = AppServer.prototype.read;
AppServer.prototype.read = function () {
  const tell = this.options.onNotification;
  const kids = new Set();
  this.options = { ...this.options, onNotification: (n) => {
    const { item, threadId } = n.params ?? {};
    if (item?.agentThreadId) kids.add(item.agentThreadId);
    if (n.method === 'turn/started' || n.method === 'turn/completed') late.order.push(`${kids.has(threadId) ? 'sub-agent' : 'main'} ${n.method.slice(5)}`);
    if (late.on && kids.has(threadId)) return void late.held.push(() => tell(n));
    tell(n);
  } };
  return read.call(this);
};
const hold = (t) => {
  Object.assign(late, { on: true, held: [], order: [] });
  t.after(() => (late.on = false));
};
const release = () => {
  late.on = false;
  for (const one of late.held.splice(0)) one();
};
const children = (w) => w.bodies.filter((one) => one.who !== ROOT);
const mainRests = () => until(() => late.order.at(-1) === 'main completed');

for (const model of [CODE, CLASSIC]) for (const what of ['new', 'resting']) test(`${model}: a turn waits for the work it gave a ${what} sub-agent, heard of only after the main thread rests`, { skip, timeout: 60_000 }, async (t) => {
  const w = world(t, model, async (who, k) => {
    if (who !== ROOT) return [words(`answer ${k}`)];
    if (k === 0) return [spawn('child_a')];
    if (what === 'resting' && k === 1) return [agent('wait_agent', { timeout_ms: 20_000 })];
    if (what === 'resting' && k === 2) return hold(t), [agent('followup_task', { target: 'child_a', message: 'go on' })];
    return [words(`main ${k}`)];
  });
  if (what === 'new') hold(t);
  const a = await w.open_();
  await a.send('go');
  await until(() => late.on);
  await mainRests();
  let ended = false;
  const end = a.turnEnd().finally(() => (ended = true));
  await new Promise((r) => setTimeout(r, 1_200));
  assert.equal(ended, false, 'the turn is open while the work has not begun');
  release();
  assert.equal((await end).status, 'completed');
  const runs = what === 'new' ? 1 : 2;
  assert.equal(children(w).length, runs);
  const child = w.children().get('child_a');
  assert.equal(w.asked.filter((id) => id === child.id).length, runs, 'its requests are admitted and booked under it, in this turn');
  assert.ok(JSON.stringify(w.bodies.at(-1).body.input).includes(`answer ${runs - 1}`) && w.bodies.at(-1).who === ROOT, 'the main thread read its answer');
  await a.close();
});

for (const model of [CODE, CLASSIC]) test(`${model}: a message left for a resting sub-agent gives it no work: the turn does not wait`, { skip, timeout: 60_000 }, async (t) => {
  const w = world(t, model, async (who, k) => {
    if (who !== ROOT) return [words('answer')];
    return [[spawn('child_a')], [agent('wait_agent', { timeout_ms: 20_000 })], [agent('send_message', { target: 'child_a', message: 'for later' })]][k] ?? [words('done')];
  });
  const a = await w.open_();
  await a.send('go');
  await until(() => w.bodies.filter((one) => one.who === ROOT).length === 4);
  const from = Date.now();
  assert.equal((await a.turnEnd()).status, 'completed');
  assert.ok(Date.now() - from < 5_000, `${Date.now() - from} ms`);
  assert.equal(children(w).length, 1);
  await a.close();
});

for (const model of [CODE, CLASSIC]) test(`${model}: work a sub-agent never begins ends the turn failed, once, naming it, and nothing of it runs after`, { skip, timeout: 60_000 }, async (t) => {
  const w = world(t, model, async (who, k) => (who === ROOT ? (k === 0 ? [spawn('child_a')] : [words('all is well')]) : new Promise(() => {})), { more: { beginMs: 1_500 } });
  hold(t);
  const a = await w.open_();
  await a.send('go');
  const from = Date.now();
  const end = await a.turnEnd();
  assert.deepEqual(end, { status: 'failed', error: 'a sub-agent did not begin the work it was given: /root/child_a' });
  assert.ok(Date.now() - from < 15_000, `${Date.now() - from} ms`);
  assert.equal(w.events.filter((e) => e.type === 'turn_end').length, 1);
  assert.deepEqual([w.children().get('child_a').state, w.children().get('child_a').failed], ['idle', true]);
  release();
  await until(() => w.open === 0, 10_000);
  const asked = w.bodies.length;
  await new Promise((r) => setTimeout(r, 500));
  assert.equal(w.bodies.length, asked, 'nothing is asked after the end');
  assert.deepEqual(w.ran, []);
  await a.close();
});

for (const model of [CODE, CLASSIC]) test(`${model}: a sub-agent given up on that works after all sends no request the host did not admit`, { skip, timeout: 60_000 }, async (t) => {
  // Its call is answered only once it was given up on: whatever it asks next comes after that.
  const w = world(t, model, async (who, k) => (who === ROOT ? (k === 0 ? [spawn('child_a')] : [words('main')]) : k === 0 ? [lookupBy(model, 'x')] : [words('late')]), { more: { beginMs: 1_500 }, call: () => new Promise((r) => setTimeout(r, 3_500, 'found')) });
  hold(t);
  const a = await w.open_();
  await a.send('go');
  assert.equal((await a.turnEnd()).status, 'failed');
  release();
  await new Promise((r) => setTimeout(r, 2_500));
  await a.close();
  t.diagnostic(`requests of the sub-agent: ${children(w).length}`);
  assert.equal(w.asked.length, w.bodies.length, 'each request sent was admitted by the host first');
  const sent = w.bodies.length;
  await new Promise((r) => setTimeout(r, 500));
  assert.equal(w.bodies.length, sent);
});

for (const model of [CODE, CLASSIC]) test(`${model}: a stop before a sub-agent begins ends the turn at once, and nothing of it runs`, { skip, timeout: 60_000 }, async (t) => {
  const w = world(t, model, async (who, k) => (who === ROOT ? (k === 0 ? [spawn('child_a')] : [words('main')]) : new Promise(() => {})));
  hold(t);
  const a = await w.open_();
  await a.send('go');
  await mainRests();
  const from = Date.now();
  await a.interrupt();
  await a.turnEnd().catch(() => undefined);
  assert.ok(Date.now() - from < 8_000, `${Date.now() - from} ms`);
  release();
  await until(() => w.open === 0, 5_000);
  const asked = w.bodies.length;
  await new Promise((r) => setTimeout(r, 500));
  assert.equal(w.bodies.length, asked, 'nothing is asked after the stop');
  assert.deepEqual(w.ran, []);
  await a.close();
});

/** The session's log as a crash leaves it before the sub-agent began: `kept` lines of its rollout in it, or nothing of it. */
const cutLog = async (w, id, whole) => {
  const records = await w.store.read('s1');
  let begun = false;
  for (const { data } of records) {
    const streams = data?.input?.streams;
    if (!streams) continue;
    if (whole) delete streams['codex.child'];
    const rollout = streams[`rollout:${id}`];
    if (!rollout) continue;
    const at = whole || begun ? 0 : rollout.entries.findIndex((one) => one.data.includes('"task_started"'));
    if (at < 0) continue;
    begun = true;
    rollout.entries.length = at;
    if (at === 0) delete streams[`rollout:${id}`];
  }
  w.store = memorySessionStore();
  await (await w.store.open('s1')).append(records);
};
for (const model of [CODE, CLASSIC]) for (const whole of [false, true]) test(`${model}: a sub-agent a crash came before the start of${whole ? ', with nothing of it in the log,' : ''} is named to the main thread, and its work is given once more`, { skip, timeout: 60_000 }, async (t) => {
  let crashed = false;
  const said = (body) => JSON.stringify(body.input).includes(whole ? 'never began, and there is nothing of them to go on with: /root/child_a.' : 'did not begin the work you last gave them: /root/child_a.');
  const w = world(t, model, async (who, k, body) => {
    if (who !== ROOT) return crashed ? [words('done at last')] : new Promise(() => {});
    if (!crashed) return k === 0 ? [spawn('child_a')] : [words('main')];
    if (said(body) && !w.again) return (w.again = true), [whole ? spawn('child_a') : agent('followup_task', { target: '/root/child_a', message: 'do it now' })];
    return [words('all done')];
  });
  hold(t);
  const stop = new AbortController();
  const a = await w.open_(stop.signal);
  await a.send('go');
  await mainRests();
  const { id } = w.children().get('child_a');
  stop.abort();
  await a.turnEnd().catch(() => undefined);
  await a.close();
  Object.assign(late, { on: false, held: [] });
  await cutLog(w, id, whole);
  crashed = true;
  const before = children(w).length;
  const b = await w.open_();
  await b.recover();
  assert.equal((await b.turnEnd()).status, 'completed');
  assert.ok(w.again, 'the main thread was told');
  const after = children(w).slice(before);
  assert.equal(after.length, 1, 'one request of the sub-agent: its work was given once');
  assert.ok(JSON.stringify(w.bodies.at(-1).body.input).includes('done at last'), 'the main thread read its answer');
  assert.equal(w.bodies.filter((one) => one.who === ROOT && said(one.body)).at(-1).body.input.filter((item) => said({ input: [item] })).length, 1, 'told once');
  await b.close();
});
