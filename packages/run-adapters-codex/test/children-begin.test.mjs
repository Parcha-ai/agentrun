// A sub-agent given work counts from the main thread's word on it, before its own turn starts: the session's turn waits for
// it, for a bounded time. The actual pinned Codex, its model a scripted fetch; what it says of a sub-agent is held back here.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { memorySessionStore } from '@parcha/agentrun-kernel/testing';
import { AppServer } from '../dist/app-server.js';
import { Children } from '../dist/children.js';
import { agent, CLASSIC, CODE, lookupBy, outputs, ROOT, skip, spawn, until, words, world } from './children-world.mjs';

/** Holds back what Codex says of the sub-agents' own threads while `on`, from its next app-server on. `first`: the next call
 *  of that kind is heard of only after the turn it starts, with all that follows it, and with `kept` not before `go()`. */
const late = { on: false, held: [], heldBy: new Set(), open: new Set(), order: [], kinds: [], first: undefined, parked: undefined };
const read = AppServer.prototype.read;
AppServer.prototype.read = function () {
  const tell = this.options.onNotification;
  const kids = new Set();
  const begun = new Map();
  const open = new Set();
  late.open = open;
  let main;
  let parked;
  const hear = (n) => {
    const { item, threadId } = n.params ?? {};
    if (item?.agentThreadId) kids.add(item.agentThreadId), late.kinds.push(item.kind);
    // Its turn may be told before the call that gave it: any thread but the first to start a turn is a sub-agent's.
    if (n.method === 'turn/started' && (main ??= threadId) !== threadId) kids.add(threadId);
    if (n.method === 'turn/started' && kids.has(threadId)) open.add(threadId);
    if (n.method === 'turn/completed' && kids.has(threadId)) open.delete(threadId);
    if (n.method === 'turn/started' || n.method === 'turn/completed') late.order.push(`${kids.has(threadId) ? 'sub-agent' : 'main'} ${n.method.slice(5)}`);
    if (late.on && kids.has(threadId) && parked?.id !== threadId) return late.heldBy.add(threadId), void late.held.push(() => tell(n));
    tell(n);
  };
  /** The turn is told: the call may be too, at once or at `go()`. */
  const letGo = () => {
    const { after } = parked;
    late.go = () => {
      parked = undefined;
      late.parked = undefined;
      after.forEach(hear);
    };
    if (!late.kept) late.go();
  };
  this.options = { ...this.options, onNotification: (n) => {
    const { item, threadId } = n.params ?? {};
    if (late.first && n.method === 'item/started' && item?.type === 'subAgentActivity' && item.kind === late.first) {
      late.first = undefined;
      // The turn it starts may be told before it: the sub-agent's first for a spawn, its second for work given again.
      const told = (begun.get(item.agentThreadId) ?? 0) > (item.kind === 'started' ? 0 : 1);
      if (!told || late.kept) parked = { id: item.agentThreadId, after: [n] }, late.parked = item.agentThreadId;
      if (told && late.kept) {
        late.heldBy.clear();
        for (const one of late.held.splice(0)) one();
        letGo();
      }
      if (parked) return;
    }
    if (parked && threadId !== parked.id) return void parked.after.push(n);
    hear(n);
    if (n.method === 'turn/started') begun.set(threadId, (begun.get(threadId) ?? 0) + 1);
    if (parked && n.method === 'turn/started') letGo();
  } };
  return read.call(this);
};
const hold = (t) => {
  Object.assign(late, { on: true, held: [], heldBy: new Set(), order: [], kinds: [], parked: undefined });
  t.after(() => Object.assign(late, { on: false, heldBy: new Set(), first: undefined, kept: false, parked: undefined }));
};
const release = () => {
  late.on = false;
  late.heldBy.clear();
  for (const one of late.held.splice(0)) one();
};
const children = (w) => w.bodies.filter((one) => one.who !== ROOT);
/** The sub-agent child_a as the session's events tell it: said once its thread and its file have been read, which can be after the
 *  main thread's turn is over and after its own first request. */
const childA = async (w) => {
  await until(() => w.children().has('child_a'));
  return w.children().get('child_a');
};
/** The mark that the call `name` gave the sub-agent `id` (child_a) work, in a log that is then cut by hand to before that work's
 *  turn. The adapter leaves it out, or names a later turn, when it read the call's own line or the new turn's start first; that
 *  is a matter of the moment. */
const withMark = (records, name, id) => {
  const batches = records.flatMap(({ data }) => data?.input?.streams ?? []);
  const lines = batches.flatMap((streams) => Object.entries(streams).flatMap(([stream, { entries }]) => (stream.startsWith('rollout:') ? entries.map((one) => ({ streams, own: stream === `rollout:${id}`, line: JSON.parse(one.data) })) : [])));
  const { streams, line } = lines.findLast((one) => !one.own && one.line.payload.type === 'function_call' && one.line.payload.name === name);
  const turn = line.payload.call_id;
  const given = { path: '/root/child_a', ...(name === 'spawn_agent' ? {} : { last: lines.find((one) => one.own && one.line.payload.type === 'task_started').line.payload.turn_id }) };
  const mark = batches.flatMap((one) => one['codex.child-turn']?.entries ?? []).find((one) => one.data.given && one.data.turn === turn);
  if (mark) mark.data.given = given;
  else (streams['codex.child-turn'] ??= { from: 0, entries: [] }).entries.push({ data: { threadId: id, turn, given } });
};
/** The log holds the main thread's call `name` and `turns` starts of a turn in the sub-agent `id`'s file (a parent's history opens
 *  with one of its own): Codex may write a thread's file after it says what is in it, and a log cut by hand needs both. */
const bothInLog = (w, name, id, turns) => until(async () => {
  const lines = (await w.store.read('s1')).flatMap(({ data }) => Object.entries(data?.input?.streams ?? {})).flatMap(([stream, { entries }]) => (stream.startsWith('rollout:') ? entries.map((one) => [stream === `rollout:${id}`, one.data]) : []));
  return lines.filter(([own, line]) => own && line.includes('"task_started"')).length >= turns && lines.some(([own, line]) => !own && line.includes('"function_call"') && line.includes(`"name":"${name}"`));
});
/** The main thread's turn is over, whatever a sub-agent's turn says before or after it. */
const mainRests = (w, a) => until(() => late.order.findLast((one) => one.startsWith('main ')) === 'main completed').catch(async (error) => {
  const turn = await Promise.race([
    a.turnEnd().then((end) => `turn ended (${end.status})`, (cause) => `turn ended (rejected: ${cause?.name ?? 'Error'})`),
    new Promise((resolve) => setImmediate(() => resolve('turn open'))),
  ]);
  const names = new Map([...w.children().values()].map((one) => [one.id, one.title]));
  const held = [...new Set(late.on ? [...late.open, ...late.heldBy, ...(late.parked ? [late.parked] : []), ...[...w.children().values()].filter((one) => one.state !== 'idle').map((one) => one.id)] : late.parked ? [late.parked] : [])].map((id) => names.get(id) ?? id);
  const requests = w.asked.map((id) => (id === undefined ? 'main' : (names.get(id) ?? `sub-agent(${id})`)));
  assert.fail(`${error.message}; ${turn}; held open: ${held.length ? held.join(', ') : 'none'}; requests: ${requests.length ? requests.join(', ') : 'none'}; heard: ${late.order.join(', ')}`);
});

for (const model of [CODE, CLASSIC]) for (const what of ['new', 'resting', 'new and written to']) test(`${model}: a turn waits for the work it gave a ${what} sub-agent, heard of only after the main thread rests`, { skip, timeout: 60_000 }, async (t) => {
  const w = world(t, model, async (who, k) => {
    if (who !== ROOT) return [words(`answer ${k}`)];
    if (k === 0) return [spawn('child_a')];
    if (what === 'new and written to' && k === 1) return [agent('send_message', { target: 'child_a', message: 'by the way' })];
    if (what === 'resting' && k === 1) return [agent('wait_agent', { timeout_ms: 20_000 })];
    if (what === 'resting' && k === 2) return hold(t), [agent('followup_task', { target: 'child_a', message: 'go on' })];
    return [words(`main ${k}`)];
  });
  if (what !== 'resting') hold(t);
  const a = await w.open_();
  await a.send('go');
  await until(() => late.on);
  await mainRests(w, a);
  let ended = false;
  const end = a.turnEnd().finally(() => (ended = true));
  await new Promise((r) => setTimeout(r, 1_200));
  assert.equal(ended, false, 'the turn is open while the work has not begun');
  release();
  assert.equal((await end).status, 'completed');
  const runs = what === 'resting' ? 2 : 1;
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

for (const model of [CODE, CLASSIC]) test(`${model}: work given as a sub-agent's turn ends is done and its answer read too, before the session's turn ends`, { skip, timeout: 60_000 }, async (t) => {
  // The two threads' last answers come together, so the main thread's last lines reach the log around the sub-agent's end.
  for (let i = 0; i < 6; i++) {
    let first;
    let both;
    const given = new Promise((resolve) => (first = resolve));
    const met = new Promise((resolve) => (both = resolve));
    const w = world(t, model, async (who, k) => {
      if (who !== ROOT) return k === 0 ? await given : both(), [words(`answer ${k}`)];
      if (k === 0) return [spawn('child_a')];
      if (k === 1) {
        await until(() => children(w).length === 1);
        setTimeout(first, 30);
        return [agent('followup_task', { target: 'child_a', message: 'more' })];
      }
      if (k === 3) await met;
      return [words(`main ${k}`)];
    });
    const a = await w.open_();
    await a.send('go');
    assert.equal((await a.turnEnd()).status, 'completed');
    assert.equal(children(w).length, 2);
    for (const answer of ['answer 0', 'answer 1']) assert.ok(w.bodies.some((one) => one.who === ROOT && JSON.stringify(one.body.input).includes(answer)), `${answer}, time ${i}`);
    await a.close();
  }
});

test('a script reaches no tool that leaves a sub-agent a message', { skip, timeout: 60_000 }, async (t) => {
  const w = world(t, CODE, async (who, k) => (k === 0 ? [{ type: 'custom_tool_call', name: 'exec', input: "text('TOOLS ' + Object.keys(tools).join(' '))" }] : [words('done')]));
  const a = await w.open_();
  await a.send('go');
  assert.equal((await a.turnEnd()).status, 'completed');
  const said = outputs(w.bodies.at(-1).body).join(' ');
  assert.match(said, /TOOLS .*lookup/);
  assert.doesNotMatch(said, /send_message|followup_task|spawn_agent|collaboration/);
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

test('a message Codex refuses while the main thread rests is tried once there, and work never begun still ends the turn', { skip, timeout: 60_000 }, async (t) => {
  let answer;
  const w = world(t, CODE, async (who, k) => {
    if (who !== ROOT) return new Promise(() => {});
    if (k === 0) return [spawn('child_a')];
    await new Promise((resolve) => (answer = resolve));
    return [words('all is well')];
    // Past the 5 s after which the session looks for messages again.
  }, { more: { beginMs: 7_000 } });
  hold(t);
  // Codex refuses the message each time: into the turn that is about to end, and as a turn of its own.
  const { request } = AppServer.prototype;
  t.after(() => (AppServer.prototype.request = request));
  const refused = [];
  AppServer.prototype.request = function (method, params) {
    if (!JSON.stringify(params?.input ?? '').includes('hurry')) return request.call(this, method, params);
    refused.push({ method, at: Date.now() });
    return Promise.reject(new Error('refused by the test'));
  };
  const a = await w.open_();
  await a.send('go');
  await until(() => answer);
  a.steer('hurry').catch(() => undefined);
  await until(() => refused.length === 1);
  const from = Date.now();
  answer();
  const end = await Promise.race([a.turnEnd(), new Promise((resolve) => setTimeout(resolve, 25_000, { status: 'open' }))]);
  assert.equal(end.status, 'failed', `after ${Date.now() - from} ms, refused: ${refused.map(({ method, at }) => `${method} at ${at - from} ms`).join(', ')}`);
  assert.equal(w.children().get('child_a').failed, true, 'the work never begun is told');
  assert.deepEqual(refused.map(({ method }) => method), ['turn/steer', 'turn/start', 'turn/start'], 'once at the rest, once at its end');
  assert.ok(refused[2].at - from >= 7_000, 'nothing between the two');
  assert.equal(w.events.filter((e) => e.type === 'turn_end').length, 1);
  release();
  await a.close();
});

for (const model of [CODE, CLASSIC]) test(`${model}: a turn does not wait for a sub-agent interrupted before it is heard of`, { skip, timeout: 60_000 }, async (t) => {
  const w = world(t, model, async (who, k) => (who === ROOT ? ([[spawn('child_a')], [agent('interrupt_agent', { target: 'child_a' })]][k] ?? [words('stopped it')]) : new Promise(() => {})));
  hold(t);
  const a = await w.open_();
  await a.send('go');
  await mainRests(w, a);
  const from = Date.now();
  assert.equal((await a.turnEnd()).status, 'completed');
  assert.ok(Date.now() - from < 5_000, `${Date.now() - from} ms`);
  assert.ok(late.kinds.includes('interrupted'), String(late.kinds));
  release();
  await until(() => w.open === 0, 10_000);
  assert.deepEqual(w.ran, []);
  await a.close();
});

for (const model of [CODE, CLASSIC]) test(`${model}: a sub-agent that has begun may be slow, in its request and in its call, past the time it had to begin`, { skip, timeout: 60_000 }, async (t) => {
  const slow = () => new Promise((r) => setTimeout(r, 2_500));
  const w = world(t, model, async (who, k) => {
    // The main thread rests only once the sub-agent has asked its model: the time to begin is not what this row is about.
    if (who === ROOT) {
      if (k === 1) await until(() => children(w).length === 1);
      return k === 0 ? [spawn('child_a')] : [words(`main ${k}`)];
    }
    if (k > 0) return [words('answer')];
    await slow();
    return [lookupBy(model, 'x')];
  }, { more: { beginMs: 1_000 }, call: () => slow().then(() => 'found') });
  Object.assign(late, { on: false, held: [], order: [], kinds: [] });
  const a = await w.open_();
  await a.send('go');
  assert.equal((await a.turnEnd()).status, 'completed');
  assert.deepEqual([w.ran, children(w).length], [['x'], 2]);
  await a.close();
});

for (const model of [CODE, CLASSIC]) test(`${model}: a cap with no room for a sub-agent that begins late ends the turn once, in its words, and books what was sent`, { skip, timeout: 60_000 }, async (t) => {
  let full = false;
  const w = world(t, model, async (who, k) => (who === ROOT && k === 0 ? [spawn('child_a')] : [words(`${who} ${k}`)]), {
    admit: async ({ conversation }) => {
      if (conversation !== undefined) full = true;
      if (full) throw new Error('the cap of this run is reached');
    },
  });
  hold(t);
  const a = await w.open_();
  await a.send('go');
  await mainRests(w, a);
  release();
  const end = await a.turnEnd();
  t.diagnostic(JSON.stringify({ end, asked: w.asked.map((id) => (id ? 'sub-agent' : 'main')), sent: w.bodies.map((one) => one.who), booked: w.booked.length }));
  assert.equal(end.status, 'failed');
  assert.match(end.error, /the cap of this run is reached/);
  assert.equal(w.events.filter((e) => e.type === 'turn_end').length, 1);
  assert.ok(w.asked.some((id) => id !== undefined), 'the sub-agent asked');
  assert.deepEqual([children(w).length, w.booked], [0, w.bodies.map(() => undefined)], 'nothing of the sub-agent is sent or booked, and each request of the main thread is booked once');
  const asked = w.asked.length;
  await new Promise((r) => setTimeout(r, 1_000));
  assert.equal(w.asked.length, asked, 'nothing is asked after the end');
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
  assert.equal(w.booked.length, w.bodies.length, 'and each is booked, once');
  const sent = w.bodies.length;
  await new Promise((r) => setTimeout(r, 500));
  assert.equal(w.bodies.length, sent);
});

for (const model of [CODE, CLASSIC]) test(`${model}: a stop before a sub-agent begins ends the turn at once, and nothing of it runs`, { skip, timeout: 60_000 }, async (t) => {
  const w = world(t, model, async (who, k) => (who === ROOT ? (k === 0 ? [spawn('child_a')] : [words('main')]) : new Promise(() => {})));
  hold(t);
  const a = await w.open_();
  await a.send('go');
  await mainRests(w, a);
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
  withMark(records, 'spawn_agent', id);
  const turnOf = (one) => (one.data.includes('"task_started"') ? JSON.parse(one.data).payload.turn_id : undefined);
  // One started with its parent's history has the parent's turn in its own lines, under the parent's id.
  const others = new Set(records.flatMap(({ data }) => Object.entries(data?.input?.streams ?? {})).flatMap(([name, { entries }]) => (name.startsWith('rollout:') && name !== `rollout:${id}` ? entries.flatMap((one) => turnOf(one) ?? []) : [])));
  let begun = false;
  for (const { data } of records) {
    const streams = data?.input?.streams;
    if (!streams) continue;
    if (whole) delete streams['codex.child'];
    const rollout = streams[`rollout:${id}`];
    if (!rollout) continue;
    const at = whole || begun ? 0 : rollout.entries.findIndex((one) => turnOf(one) !== undefined && !others.has(turnOf(one)));
    if (at < 0) continue;
    begun = true;
    rollout.entries.length = at;
    if (at === 0) delete streams[`rollout:${id}`];
  }
  w.store = memorySessionStore();
  await (await w.store.open('s1')).append(records);
};
for (const swapped of [false, true]) for (const model of [CODE, CLASSIC]) for (const [whole, fork, written] of [[false], [true], [false, 'all'], [false, 'none', 'written to']]) test(`${model}: a sub-agent${fork === 'all' ? ' with its parent\'s history' : ''}${written ? ' written to meanwhile' : ''} a crash came before the start of${whole ? ', with nothing of it in the log,' : ''} is named to the main thread, and its work is given once more${swapped ? ', its turn heard of first' : ''}`, { skip, timeout: 60_000 }, async (t) => {
  let crashed = false;
  const said = (body) => JSON.stringify(body.input).includes(whole ? 'there is nothing of them to go on with: /root/child_a. Their work may have run in part.' : 'nothing is kept of the work you last gave them: /root/child_a. It may have run in part.');
  const w = world(t, model, async (who, k, body) => {
    if (who !== ROOT) return crashed ? [words('done at last')] : new Promise(() => {});
    if (!crashed) return k === 0 ? [spawn('child_a', fork)] : written && k === 1 ? [agent('send_message', { target: 'child_a', message: 'by the way' })] : [words('main')];
    if (said(body) && !w.again) return (w.again = true), [whole ? spawn('child_a') : agent('followup_task', { target: '/root/child_a', message: 'do it now' })];
    return [words('all done')];
  });
  hold(t);
  if (swapped) late.first = 'started';
  const stop = new AbortController();
  const a = await w.open_(stop.signal);
  await a.send('go');
  await mainRests(w, a);
  const { id } = await childA(w);
  await bothInLog(w, 'spawn_agent', id, fork === 'all' ? 2 : 1);
  stop.abort();
  await a.turnEnd().catch(() => undefined);
  await a.close();
  Object.assign(late, { on: false, held: [] });
  await cutLog(w, id, whole);
  crashed = true;
  const before = children(w).length;
  const [asked, booked] = [w.asked.length, w.booked.length];
  assert.equal(booked, asked, 'each request before the crash is booked once');
  const b = await w.open_();
  await b.recover();
  assert.equal((await b.turnEnd()).status, 'completed');
  assert.ok(w.again, `the main thread was told: ${JSON.stringify(w.bodies.at(-1).body.input).match(/These sub-agents [^"]*/g)}`);
  const after = children(w).slice(before);
  assert.equal(after.length, 1, 'one request of the sub-agent: its work was given once');
  assert.equal(w.booked.length - booked, w.asked.length - asked, 'nothing from before the crash is booked again');
  assert.ok(JSON.stringify(w.bodies.at(-1).body.input).includes('done at last'), 'the main thread read its answer');
  assert.equal(w.bodies.filter((one) => one.who === ROOT && said(one.body)).at(-1).body.input.filter((item) => said({ input: [item] })).length, 1, 'told once');
  await b.close();
});

for (const model of [CODE, CLASSIC]) test(`${model}: a message left as the runner is lost is not told to the main thread as work not begun`, { skip, timeout: 60_000 }, async (t) => {
  const w = world(t, model, async (who, k) => (who !== ROOT ? [words('answer')] : ([[spawn('child_a')], [agent('wait_agent', { timeout_ms: 20_000 })], [agent('send_message', { target: 'child_a', message: 'for later' })]][k] ?? [words(`main ${k}`)])));
  const a = await w.open_();
  await a.send('go');
  assert.equal((await a.turnEnd()).status, 'completed');
  await a.close();
  // The log without the marks that nothing was to begin, as a crash just before them leaves it.
  const records = await w.store.read('s1');
  withMark(records, 'spawn_agent', w.children().get('child_a').id);
  withMark(records, 'send_message', w.children().get('child_a').id);
  let given = 0;
  for (const { data } of records) {
    const marks = data?.input?.streams?.['codex.child-turn'];
    if (!marks) continue;
    given += marks.entries.filter((one) => one.data.given).length;
    for (const one of marks.entries) if (one.data.told) one.data = { threadId: 'none', turn: 'none', told: true };
  }
  assert.equal(given, 2);
  w.store = memorySessionStore();
  await (await w.store.open('s1')).append(records);
  const b = await w.open_();
  await b.send('again');
  assert.equal((await b.turnEnd()).status, 'completed');
  assert.doesNotMatch(JSON.stringify(w.bodies.at(-1).body.input), /nothing is kept of the work|nothing of them to go on with/);
  await b.close();
});

test('a message a sub-agent leaves is not taken for its answer: while it is waited for, and after a restart', { skip, timeout: 60_000 }, async (t) => {
  const script = async (who, k) => (who === ROOT ? (k === 0 ? [spawn('child_a')] : [words(`main ${k}`)]) : k === 0 ? [agent('send_message', { target: '/root', message: 'by the way' })] : [words('the answer')]);
  const w = world(t, CODE, script);
  const a = await w.open_();
  await a.send('go');
  assert.equal((await a.turnEnd()).status, 'completed');
  await a.close();
  const records = await w.store.read('s1');
  const from = (raw) => (raw.includes('"author":"/root/child_a"') ? JSON.parse(raw).payload.content[0].text.split('\n')[0] : undefined);
  const rollouts = records.flatMap(({ data }) => Object.entries(data?.input?.streams ?? {})).filter(([name]) => name.startsWith('rollout:'));
  const lines = rollouts.flatMap(([, { entries }]) => entries.map((one) => one.data));
  const message = lines.find((raw) => from(raw) === 'Message Type: MESSAGE');
  const answer = lines.find((raw) => from(raw) === 'Message Type: FINAL_ANSWER');
  assert.ok(message && answer, 'the main thread read its message and, before the turn ended, its answer');

  const children = Object.assign(new Children({}), { unread: new Map([['one', 1]]), known: new Map([['one', { record: { agentPath: '/root/child_a' } }]]) });
  children.readLine(message);
  assert.deepEqual([children.unread.size, children.reading.size], [1, 0], 'its message leaves its answer unread');
  children.readLine(answer);
  assert.deepEqual([children.unread.size, children.reading.size], [0, 1]);

  // The log as a crash leaves it once the main thread has read the message and not the answer.
  let cut = false;
  const root = rollouts.find(([, { entries }]) => entries.some((one) => from(one.data)))[0];
  for (const { data } of records) {
    const rollout = data?.input?.streams?.[root];
    if (!rollout) continue;
    const at = cut ? 0 : rollout.entries.findIndex((one) => one.data === answer);
    if (at < 0) continue;
    cut = true;
    rollout.entries.length = at;
    if (at === 0) delete data.input.streams[root];
  }
  w.store = memorySessionStore();
  await (await w.store.open('s1')).append(records);
  const b = await w.open_();
  await b.send('again');
  assert.equal((await b.turnEnd()).status, 'completed');
  assert.ok(w.bodies.some((one) => JSON.stringify(one.body.input).includes('their last answer did not reach you: /root/child_a')), 'the main thread is told of the answer');
  await b.close();
});

const TOLD = /nothing is kept of the work you last gave them|nothing of them to go on with/;
const marksOf = async (w) => (await w.store.read('s1')).flatMap(({ data }) => data?.input?.streams?.['codex.child-turn']?.entries.map((one) => one.data) ?? []);
const toldTo = (w) => w.bodies.filter((one) => one.who === ROOT).at(-1).body.input.filter((item) => TOLD.test(JSON.stringify(item))).length;

for (const model of [CODE, CLASSIC]) test(`${model}: a sub-agent whose turn is in the log, heard of before the call that gave it, is told as interrupted and never as work nothing is kept of`, { skip, timeout: 60_000 }, async (t) => {
  let crashed = false;
  const w = world(t, model, async (who, k) => (who !== ROOT ? new Promise(() => {}) : !crashed && k === 0 ? [spawn('child_a')] : [words('main')]));
  hold(t);
  late.first = 'started';
  const stop = new AbortController();
  const a = await w.open_(stop.signal);
  await a.send('go');
  await mainRests(w, a);
  await until(() => children(w).length === 1);
  const { id } = await childA(w);
  await until(async () => (await w.store.read('s1')).some(({ data }) => data?.input?.streams?.[`rollout:${id}`]?.entries.some((one) => one.data.includes('"task_started"'))));
  stop.abort();
  await a.turnEnd().catch(() => undefined);
  await a.close();
  Object.assign(late, { on: false, held: [] });
  crashed = true;
  const [asked, booked] = [w.asked.length, w.booked.length];
  assert.equal(booked, asked, 'its request is booked once');
  const b = await w.open_();
  assert.equal(w.asked.length, asked, 'nothing starts by itself');
  await b.recover();
  assert.equal((await b.turnEnd()).status, 'completed');
  assert.equal(toldTo(w), 0);
  assert.match(JSON.stringify(w.bodies.at(-1).body.input), /interrupted before they finished, and are not running now: \/root\/child_a/);
  assert.equal(children(w).length, 1, 'its work is not given again');
  assert.equal(w.booked.length - booked, w.asked.length - asked);
  await b.close();
});

for (const model of [CODE, CLASSIC]) for (const swapped of [false, true]) test(`${model}: work a sub-agent did is one turn, with one mark at most, ${swapped ? 'its turn heard of before the call' : 'its call heard of first'}`, { skip, timeout: 60_000 }, async (t) => {
  const w = world(t, model, async (who, k) => (who !== ROOT ? [words('answer')] : ([[spawn('child_a')], [agent('wait_agent', { timeout_ms: 20_000 })]][k] ?? [words('main')])));
  if (swapped) late.first = 'started';
  t.after(() => (late.first = undefined));
  const a = await w.open_();
  await a.send('go');
  assert.equal((await a.turnEnd()).status, 'completed');
  await a.close();
  assert.equal(children(w).length, 1);
  assert.equal(late.first, undefined);
  const marks = (await marksOf(w)).filter((one) => one.given);
  assert.ok(marks.length === 1 || (swapped && marks.length === 0), JSON.stringify(marks));
  const b = await w.open_();
  await b.send('again');
  assert.equal((await b.turnEnd()).status, 'completed');
  assert.equal(toldTo(w), 0, 'nothing to tell');
  assert.equal(children(w).length, 1);
  await b.close();
});

for (const model of [CODE, CLASSIC]) for (const swapped of [false, true]) test(`${model}: of work given twice only the second, lost, is told, and once over two restarts${swapped ? ', its turn heard of first' : ''}`, { skip, timeout: 60_000 }, async (t) => {
  let crashed = 0;
  const w = world(t, model, async (who, k) => {
    if (who !== ROOT) return k === 0 ? [words('first answer')] : new Promise(() => {});
    if (crashed === 1) return new Promise(() => {});
    if (crashed) return [words('all done')];
    if (k === 0) return [spawn('child_a')];
    if (k === 1) return [agent('wait_agent', { timeout_ms: 20_000 })];
    if (k === 2) {
      hold(t);
      if (swapped) late.first = 'interacted';
      return [agent('followup_task', { target: 'child_a', message: 'go on' })];
    }
    return [words('main')];
  });
  const lose = async (session, stop) => {
    stop.abort();
    await session.turnEnd().catch(() => undefined);
    await session.close();
    Object.assign(late, { on: false, held: [] });
  };
  const first = new AbortController();
  const a = await w.open_(first.signal);
  await a.send('go');
  await until(() => late.on);
  await mainRests(w, a);
  await until(() => children(w).length === 2);
  assert.equal(late.first, undefined);
  const { id } = await childA(w);
  await bothInLog(w, 'followup_task', id, 2);
  await lose(a, first);
  // The log as a crash leaves it before the second turn's start is in it.
  const records = await w.store.read('s1');
  withMark(records, 'followup_task', id);
  let turns = 0;
  for (const { data } of records) {
    const rollout = data?.input?.streams?.[`rollout:${id}`];
    if (!rollout) continue;
    const at = turns > 1 ? 0 : rollout.entries.findIndex((one) => one.data.includes('"task_started"') && ++turns > 1);
    if (at < 0) continue;
    rollout.entries.length = at;
    if (at === 0) delete data.input.streams[`rollout:${id}`];
  }
  w.store = memorySessionStore();
  await (await w.store.open('s1')).append(records);
  crashed = 1;
  const second = new AbortController();
  const b = await w.open_(second.signal);
  const before = w.bodies.length;
  await b.recover();
  await until(() => w.bodies.length > before);
  assert.equal(toldTo(w), 1, 'told');
  await lose(b, second);
  crashed = 2;
  const c = await w.open_();
  await c.recover();
  assert.equal((await c.turnEnd()).status, 'completed');
  assert.equal(toldTo(w), 1, 'told once');
  assert.equal(children(w).length, 2, 'nothing of it runs again by itself');
  assert.equal(w.booked.length, w.asked.length, 'every request is booked once');
  await c.close();
});

for (const model of [CODE, CLASSIC]) test(`${model}: work given again whose turn is in the log before the call is heard of leaves no mark, and is told as interrupted, once over two restarts`, { skip, timeout: 60_000 }, async (t) => {
  let crashed = 0;
  const w = world(t, model, async (who, k) => {
    if (who !== ROOT) return k === 0 ? [words('first answer')] : new Promise(() => {});
    if (crashed === 1) return new Promise(() => {});
    if (crashed) return [words('all done')];
    if (k === 2) {
      hold(t);
      Object.assign(late, { first: 'interacted', kept: true, go: undefined });
    }
    return [[spawn('child_a')], [agent('wait_agent', { timeout_ms: 20_000 })], [agent('followup_task', { target: 'child_a', message: 'go on' })]][k] ?? [words('main')];
  });
  const lose = async (session, stop) => {
    stop.abort();
    await session.turnEnd().catch(() => undefined);
    await session.close();
    Object.assign(late, { on: false, held: [], kept: false });
  };
  const told = () => w.bodies.filter((one) => one.who === ROOT).at(-1).body.input.filter((item) => /interrupted before they finished, and are not running now: \/root\/child_a\./.test(JSON.stringify(item))).length;
  const first = new AbortController();
  const a = await w.open_(first.signal);
  await a.send('go');
  await until(() => late.go && children(w).length === 2).catch((error) => assert.fail(`${error.message}; the call ${late.go ? 'came' : 'did not come'} after its turn, sub-agent requests: ${children(w).length}, heard: ${late.order.join(', ')}`));
  const { id } = await childA(w);
  /** The turns begun in the log: the sub-agent's (`its`), or the main thread's. */
  const starts = async (its) => (await w.store.read('s1')).flatMap(({ data }) => Object.entries(data?.input?.streams ?? {})).filter(([name]) => name.startsWith('rollout:') && name.endsWith(id) === its).flatMap(([, { entries }]) => entries).filter((one) => one.data.includes('"task_started"')).length;
  await until(async () => (await starts(true)) === 2);
  late.go();
  await mainRests(w, a);
  await lose(a, first);
  assert.equal((await marksOf(w)).filter((one) => one.given).length, 1, 'the mark of its first work alone');
  const [asked, booked, turns] = [w.asked.length, w.booked.length, await starts(false)];
  assert.equal(booked, asked, 'each request before the crash is booked once');
  crashed = 1;
  const second = new AbortController();
  const b = await w.open_(second.signal);
  const before = w.bodies.length;
  await b.recover();
  await until(() => w.bodies.length > before);
  assert.deepEqual([told(), toldTo(w)], [1, 0], 'told as interrupted, and of nothing as lost');
  // Lost again once the turn that reads it is in the log.
  await until(async () => (await starts(false)) > turns);
  assert.equal(w.asked.length - asked, 1, 'asked once');
  await lose(b, second);
  crashed = 2;
  const c = await w.open_();
  await c.recover();
  assert.equal((await c.turnEnd()).status, 'completed');
  assert.deepEqual([told(), toldTo(w)], [1, 0], 'told once');
  assert.equal(w.bodies.at(-1).body.input.filter((item) => item.type === 'agent_message' && JSON.stringify(item).includes('first answer')).length, 1, 'its first answer reached the main thread once');
  assert.deepEqual([w.asked.length - asked, w.booked.length - booked], [2, 2], 'one request a restart, booked once each');
  assert.equal(new Set([...w.asked.slice(asked), ...w.booked.slice(booked)]).size, 1, 'the main thread alone: nothing of the sub-agent is booked again');
  assert.ok(!w.asked.slice(asked).includes(id));
  assert.equal(children(w).length, 2, 'nothing of it runs again by itself');
  await c.close();
});

test('a sub-agent\'s file is read no more once the last lines of its thread are kept', async () => {
  const written = [];
  const lines = ['{"ordinal":1,"type":"event_msg"}'];
  const machine = { signal: new AbortController().signal };
  const children = new Children({ main: async () => {}, machine, journal: { append: (_stream, line) => void written.push(line) } });
  const child = { record: { threadId: 'one', agentPath: '/root/one' }, lines: [], logged: new Set(), entry: { wrote() {} }, tail: { sync: async () => {}, read: () => lines.splice(0), close() {} } };
  children.known.set('one', child);
  await children.syncAll();
  // A read that has begun, and one after it.
  const begun = children.syncAll();
  children.close();
  lines.push('{"ordinal":2,"type":"event_msg"}');
  await begun;
  await children.syncAll();
  children.mirror();
  assert.deepEqual(written, ['{"ordinal":1,"type":"event_msg"}']);
});
