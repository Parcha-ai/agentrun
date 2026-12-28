// An agent that does not open its session in time is ended and started once more, as long as no model request has been
// asked for: one slow step of the opening is not the run's end.
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test as nodeTest } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { ACP_CODES } from '@parcha/agentrun-harness-acp';
import { memorySessionStore } from '@parcha/agentrun-kernel/testing';
import { fakeEvents, fakeRecipe, openSession, scratch, until } from './helpers.mjs';
import { STATE_BUDGET, stateRestarted } from '../dist/state.js';

const test = (name, fn) => nodeTest(name, { timeout: 60_000 }, fn);
const START_MS = 3_000;
const SLOW = /session\/new took longer than 3000 ms/;
const alive = (pid) => {
  try {
    return process.kill(pid, 0);
  } catch {
    return false;
  }
};

/** Claims of one session, whose agent never answers its session's opening in the `hangs` starts. `asks`: the
 *  starts whose proxy asks for a model request, and books it. `loads`: only a load is never answered; `signIn`: only the
 *  sign-in. `grow`: what each message adds to the agent's store. `left`: the earlier starts' processes still running as each start begins; `paid`: the requests asked for and
 *  booked by then. */
function claims(t, { hangs, loads = false, signIn = false, grow, asks = [], billing = { kind: 'proxy' }, script = [{ say: 'answer 0' }, { say: 'answer 1' }] }) {
  const dir = scratch();
  const store = memorySessionStore();
  const login = join(dir, 'sign-in');
  mkdirSync(login);
  writeFileSync(join(login, 'token.json'), 'signed in');
  const slow = signIn ? { auth: { methods: ['fake-login'], home: { method: 'fake-login', env: 'FAKE_LOGIN_HOME', file: 'token.json' }, hangStarts: hangs } } : { hangStarts: hangs, hangLoads: loads };
  const recipe = fakeRecipe(dir, { script, ...slow, ...(grow ? { grow } : {}), countFile: join(dir, 'events.jsonl') }, { billing, ...(signIn ? { env: { FAKE_LOGIN_HOME: login }, authMethod: 'fake-login' } : {}) });
  const events = (type) => fakeEvents(recipe).filter((event) => event.type === type);
  const [left, paid, count] = [[], [], { asked: 0, booked: 0 }];
  const models = { beforeRequest: async () => ({ turn: count.asked++ }), afterRequest: async () => void count.booked++ };
  let starts = 0;
  const proxy = async ({ models: hooks }) => {
    if (asks.includes(++starts)) await hooks.afterRequest(await hooks.beforeRequest({ model: 'm' }), {});
    return { env: {}, close: async () => {} };
  };
  const open = (more = {}) => openSession(t, recipe, { store, models, sessionsDir: join(dir, 'sessions'), options: { startMs: START_MS, beforeStart: async () => void (left.push(events('start').filter(({ pid }) => alive(pid)).length), paid.push({ ...count })), ...(billing.kind === 'proxy' ? { proxy } : {}) }, ...more });
  const say = async ({ session }, words) => (await session.send(words), session.turnEnd());
  return { open, say, events, left, paid, count };
}

test('an agent that does not open in time is started once more, its first process gone, and the message is answered once', async (t) => {
  const { open, say, events, left } = claims(t, { hangs: [1] });
  const opened = await open();
  const end = await say(opened, 'say heron');
  assert.deepEqual([end.status, end.error], ['completed', undefined]);
  assert.deepEqual([events('start').length, events('new').length, events('prompt').length], [2, 1, 1]);
  assert.deepEqual(left, [0, 0], 'nothing of the first start runs as the second begins');
  assert.equal(opened.events.filter((event) => event.type === 'text').map((event) => event.delta).join(''), 'answer 0');
});

test('nothing is asked for or booked for the first start, and a request of the second is booked once', async (t) => {
  const { open, say, paid, count } = claims(t, { hangs: [1], asks: [2] });
  assert.equal((await say(await open(), 'say heron')).status, 'completed');
  assert.deepEqual(paid, Array(2).fill({ asked: 0, booked: 0 }));
  assert.deepEqual(count, { asked: 1, booked: 1 });
});

test('one that is slow both times ends the turn, saying so, with no third start', async (t) => {
  const { open, say, events } = claims(t, { hangs: [1, 2, 3] });
  const end = await say(await open(), 'say heron');
  assert.equal(end.status, 'failed');
  assert.match(end.error, SLOW);
  assert.deepEqual([events('start').length, events('prompt').length], [2, 0]);
});

test('one slow to sign in is started once more, and the message is answered once', async (t) => {
  const { open, say, events, left } = claims(t, { hangs: [1], signIn: true });
  const end = await say(await open(), 'say heron');
  assert.deepEqual([end.status, end.error], ['completed', undefined]);
  assert.deepEqual([events('start').length, events('authenticate').length, events('new').length, events('prompt').length], [2, 1, 1, 1]);
  assert.deepEqual(left, [0, 0]);
});

test('one slow to sign in both times ends the turn, saying so, with no third start', async (t) => {
  const { open, say, events } = claims(t, { hangs: [1, 2, 3], signIn: true });
  const end = await say(await open(), 'say heron');
  assert.equal(end.status, 'failed');
  assert.match(end.error, new RegExp(`^${ACP_CODES.authFailed}: .*authenticate took longer than 3000 ms`));
  assert.deepEqual([events('start').length, events('new').length], [2, 0]);
});

test('one slow to load its session is started once more and goes on in that session', async (t) => {
  const { open, say, events } = claims(t, { hangs: [2] });
  const first = await open();
  assert.equal((await say(first, 'say heron')).status, 'completed');
  await first.session.close();
  const second = await open();
  assert.equal((await say(second, 'say egret')).status, 'completed');
  assert.deepEqual([events('start').length, events('new').length, events('load').length], [3, 1, 1], 'no new session');
  assert.equal(events('load')[0].sessionId, events('new')[0].sessionId);
});

test('one slow to load its session both times goes on in a new session, as before', async (t) => {
  const { open, say, events } = claims(t, { hangs: [2, 3], loads: true });
  const first = await open();
  await say(first, 'say heron');
  await first.session.close();
  const end = await say(await open(), 'say egret');
  assert.equal(end.status, 'completed', end.error);
  assert.deepEqual([events('start').length, events('new').length, events('load').length], [3, 2, 0]);
});

test('one whose session was given up and is slow to open the next is started once more: the person is told once, and the message has the conversation once', async (t) => {
  const { open, say, events, left } = claims(t, { hangs: [2], grow: { bytes: STATE_BUDGET } });
  const first = await open();
  assert.equal((await say(first, 'say heron')).status, 'completed');
  await first.session.close();
  const second = await open();
  const end = await say(second, 'say egret');
  assert.equal(end.status, 'completed', end.error);
  assert.deepEqual([events('start').length, events('new').length, events('load').length, events('prompt').length], [3, 2, 0, 2]);
  assert.deepEqual(left, [0, 0, 0], 'nothing of the slow start runs as the next begins');
  assert.equal(second.events.filter((event) => event.type === 'notice' && event.text === stateRestarted).length, 1);
  const text = events('prompt')[1].text.join('\n');
  assert.deepEqual(['say heron', 'say egret'].map((words) => text.split(words).length - 1), [1, 1]);
});

for (const [what, more] of [['a model request was asked for', { asks: [1] }], ['its requests are not counted', { billing: { kind: 'plan', maxTurns: 50, maxToolCalls: 50 } }]])
  test(`it is not started again where ${what}`, async (t) => {
    const { open, say, events } = claims(t, { hangs: [1], ...more });
    const end = await say(await open(), 'say heron');
    assert.equal(end.status, 'failed');
    assert.match(end.error, SLOW);
    assert.equal(events('start').length, 1);
  });

test('a stop while it opens is followed by no second start', async (t) => {
  const { open, events } = claims(t, { hangs: [1] });
  const { session } = await open();
  await session.send('say heron');
  await until(() => events('hang').length === 1, 'the opening');
  await session.interrupt();
  await delay(START_MS + 1_000);
  assert.equal(events('start').length, 1);
});
