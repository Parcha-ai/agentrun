// A platform that stops a machine may signal every process in it, the agent's too. The host drains, so the turn has to go
// on where the run is taken up next: a host that closes is asked (SessionIO.hostCloses), and the turn is left open, never
// ended failed. The fake agent, and each real program that is installed (AGENTRUN_TEST_GROK, _MUSE, _AGY name them; unset,
// its rows skip) against a fake origin. No real model.
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { test as nodeTest } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { memorySessionStore } from '@parcha/agentrun-kernel/testing';
import { AGY_MODELS, agyAdapter, grokAdapter, museAdapter, recipeProblems } from '@parcha/agentrun-harness-acp';
import { startAgent } from '../dist/host/agent.js';
import { fakeAnthropic } from './fake-anthropic.mjs';
import { CLIENT_GONE } from '@parcha/agentrun-kernel/kernel';
import { recoveryNote } from '@parcha/agentrun-kernel/process';
import { fakeResponses } from './fake-responses.mjs';
import { fakeEvents, fakeRecipe, openSession, scratch, stateOf, tool, transcript, until } from './helpers.mjs';

const skip = process.platform === 'linux' ? false : 'reads /proc (Linux)';
const test = (name, options, fn) => nodeTest(name, { timeout: 120_000, ...options, skip: skip || options.skip || false }, fn);
const STOPS = ['SIGTERM', 'SIGINT', 'SIGHUP'];

const field = (pid, name) => {
  try {
    return readFileSync(`/proc/${pid}/${name}`, 'utf8');
  } catch {
    return '';
  }
};
const alive = (pid) => /^State:\s+[^ZX\s]/m.test(field(pid, 'status'));
/** Every process below this one, by parent, as a machine's stop finds them. */
function below() {
  const parents = new Map();
  for (const name of readdirSync('/proc')) {
    const parent = /^\d+$/.test(name) && /^PPid:\s+(\d+)/m.exec(field(name, 'status'))?.[1];
    if (parent) parents.set(Number(parent), [...(parents.get(Number(parent)) ?? []), Number(name)]);
  }
  const found = [];
  for (const next of [[process.pid]]) for (let i = 0; i < next.length; i++) for (const child of parents.get(next[i]) ?? []) (next.push(child), found.push(child));
  return found.filter(alive);
}
/** The machine's stop: each signal to every process below this one. Which were there. */
function stopMachine() {
  const all = below();
  for (const signal of STOPS) for (const pid of all) try { process.kill(pid, signal); } catch { /* gone */ }
  return all;
}
const ended = (session) => session.turnEnd().then((e) => e, (error) => ({ status: 'failed', error: String(error) }));

/** The turn ends the session's records hold. */
const ends = async (store) => (await transcript(store)).filter((entry) => entry.type === 'turn').map((entry) => entry.status);

test('the agent killed by the machine\'s stop while its host closes: the turn ends interrupted with no end written, and the next opening goes on with it, our call made once', {}, async (t) => {
  let ran = 0;
  let go;
  const held = new Promise((resolve) => (go = resolve));
  const lookup = tool('lookup', async () => (ran++, 'found'));
  const slow = tool('slow', async () => (await held, 'late'), 'safe');
  const [store, dir, cwd] = [memorySessionStore(), scratch(), scratch()];
  const recipe = fakeRecipe(dir, { script: [{ call: 'lookup', args: {} }, { call: 'slow', args: {} }, { say: 'done' }], style: 'antigravity' });
  let asked = 0;
  const first = await openSession(t, recipe, { store, cwd, sessionsDir: join(dir, 's'), tools: [lookup, slow], io: { hostCloses: async () => (asked++, true) } });
  await first.session.send('go');
  await until(() => ran === 1, 'our first tool to run');
  await delay(300);
  stopMachine();
  await delay(200);
  go();
  const end = await ended(first.session);
  assert.deepEqual([end.status, end.error, asked, first.session.state], ['interrupted', undefined, 1, 'open_turn']);
  assert.deepEqual(await ends(store), [], 'no end written');
  assert.ok(recoveryNote(await stateOf(store)), 'the next opening has a turn to go on with');
  await first.session.close();
  const second = await openSession(t, recipe, { store, cwd, sessionsDir: join(dir, 's'), tools: [lookup, slow] });
  assert.equal(second.session.state, 'open_turn');
  await second.session.recover();
  assert.equal((await ended(second.session)).status, 'completed');
  assert.deepEqual(await ends(store), ['completed']);
});

test('the agent killed as it starts while its host closes: no end written, and the next opening takes the message', {}, async (t) => {
  const [store, dir, cwd] = [memorySessionStore(), scratch(), scratch()];
  const recipe = fakeRecipe(dir, { script: [{ say: 'done' }], style: 'antigravity' });
  // A program that never answers the protocol: it is still starting when it ends.
  const first = await openSession(t, { ...recipe, command: process.execPath, args: ['-e', 'setInterval(() => {}, 1000)'] }, { store, cwd, sessionsDir: join(dir, 's'), io: { hostCloses: async () => true } });
  await first.session.send('go');
  await until(() => below().length > 0, 'the program to start');
  await delay(300);
  stopMachine();
  const end = await ended(first.session);
  assert.deepEqual([end.status, end.error, first.session.state], ['interrupted', undefined, 'open_turn']);
  assert.deepEqual(await ends(store), [], 'no end written');
  await first.session.close();
  const second = await openSession(t, recipe, { store, cwd, sessionsDir: join(dir, 's') });
  await second.session.recover();
  assert.equal((await ended(second.session)).status, 'completed');
  assert.deepEqual(await ends(store), ['completed']);
});

for (const [whose, step] of [["the agent's own", { native: 'execute', title: 'sh deploy.sh', input: { command: 'sh deploy.sh' }, spawn: ['/bin/sleep', '30'], spawnWaitMs: 30_000 }], ['ours', { call: 'deploy', args: {} }]]) {
  test(`a command of ${whose} cut by the machine's stop while its host closes: the next opening's agent reads that it may have taken effect, and it is not run again`, {}, async (t) => {
    const [store, dir, cwd] = [memorySessionStore(), scratch(), scratch()];
    const recipe = fakeRecipe(dir, { script: [step, { say: 'done' }], style: 'cursor' });
    let ran = 0;
    const deploy = tool('deploy', () => (ran++, new Promise(() => {})), 'never');
    const commands = () => ran + fakeEvents(recipe).filter((e) => e.type === 'spawned').length;
    const first = await openSession(t, recipe, { store, cwd, sessionsDir: join(dir, 's'), tools: [deploy], gate: async () => 'allow', io: { hostCloses: async () => true } });
    await first.session.send('go');
    await until(() => commands() === 1, 'the command to start');
    await delay(300);
    stopMachine();
    const end = await ended(first.session);
    assert.deepEqual([end.status, first.session.state], ['interrupted', 'open_turn'], end.error);
    await first.session.close();
    const second = await openSession(t, recipe, { store, cwd, sessionsDir: join(dir, 's'), tools: [deploy], gate: async () => 'allow' });
    await second.session.recover();
    assert.equal((await ended(second.session)).status, 'completed');
    const told = fakeEvents(recipe).filter((e) => e.type === 'prompt').at(-1).text.join('\n');
    assert.match(told, whose === 'ours' ? /\[Recovery\][\s\S]*deploy\(\{\}\), call call_0: interrupted[\s\S]*it may have taken effect/ : /\[Recovery\][\s\S]*does not hold the calls of your own tools: one you made in that turn may have taken effect/, told);
    assert.doesNotMatch(told, /not executed|did not run|had started|It is safe to repeat/i);
    assert.equal(commands(), 1, 'never run again');
  });
}

for (const [what, io] of [['its host goes on', { hostCloses: async () => false }], ['a host that answers nothing of it', {}]]) {
  test(`(control: ${what}) the same end of the agent fails the turn, as it did`, {}, async (t) => {
    let ran = 0;
    const recipe = fakeRecipe(scratch(), { script: [{ call: 'lookup', args: {} }, { say: 'done' }], style: 'antigravity' });
    const { session, store } = await openSession(t, recipe, { tools: [tool('lookup', async () => (ran++, await delay(1_000), 'found'))], io });
    await session.send('go');
    await until(() => ran === 1, 'our tool to run');
    stopMachine();
    const end = await ended(session);
    assert.equal(end.status, 'failed');
    assert.match(String(end.error), /ACP_AGENT_EXITED/);
    assert.deepEqual(await ends(store), ['failed']);
  });
}

for (const [what, closes, left] of [['closes: the turn is left open, no end written, and the next opening goes on with it', true, ['open_turn', []]], ['goes on: the turn ends interrupted, and the session takes the next message', false, ['idle', ['interrupted']]]]) {
  test(`an agent that cancels its own turn on a stop signal while its host ${what}`, {}, async (t) => {
    const [store, dir, cwd] = [memorySessionStore(), scratch(), scratch()];
    const recipe = fakeRecipe(dir, { tally: join(dir, 'tally'), script: [{ hang: true, once: true }, { say: 'done' }], style: 'cursor', termCancels: true });
    let asked = 0;
    const first = await openSession(t, recipe, { store, cwd, sessionsDir: join(dir, 's'), io: { hostCloses: async () => (asked++, closes) } });
    await first.session.send('go');
    await until(() => fakeEvents(recipe).some((e) => e.type === 'hang'), 'the model to be asked');
    for (const pid of below()) if (/fake-acp-agent/.test(field(pid, 'cmdline'))) process.kill(pid, 'SIGTERM');
    const end = await ended(first.session);
    assert.deepEqual([end.status, end.error, asked], ['interrupted', undefined, 1]);
    assert.deepEqual([first.session.state, await ends(store)], left);
    await first.session.close();
    const second = await openSession(t, recipe, { store, cwd, sessionsDir: join(dir, 's') });
    await (closes ? second.session.recover() : second.session.send('go on'));
    const done = await ended(second.session);
    assert.equal(done.status, 'completed', done.error);
    assert.deepEqual(await ends(store), [...left[1], 'completed']);
  });
}

for (const http of [true, false]) {
  test(`our call cut by the agent's own end, MCP over ${http ? 'HTTP' : 'stdio'}: its signal says the client went, whichever is heard first`, {}, async (t) => {
    let signal;
    const slow = tool('slow', (_args, context) => ((signal = context.signal), new Promise((resolve) => context.signal.addEventListener('abort', () => resolve('cut'), { once: true }))));
    const recipe = fakeRecipe(scratch(), { script: [{ call: 'slow', args: {} }, { say: 'done' }], style: 'cursor', http });
    const { session } = await openSession(t, recipe, { tools: [slow] });
    await session.send('go');
    await until(() => signal !== undefined, 'our tool to run');
    const running = below();
    const bridges = running.filter((pid) => field(pid, 'cmdline').includes('mcp-stdio'));
    for (const pid of bridges) process.kill(pid, 'SIGKILL');
    if (bridges.length) await delay(200);
    for (const pid of running) if (/fake-acp-agent/.test(field(pid, 'cmdline'))) process.kill(pid, 'SIGKILL');
    await ended(session);
    assert.equal(signal.reason.message, CLIENT_GONE);
  });
}

test("a person's stop is never taken for the host's close: its host is not asked", {}, async (t) => {
  let asked = 0;
  let ran = 0;
  const { session } = await openSession(t, fakeRecipe(scratch(), { script: [{ call: 'lookup', args: {} }, { hang: true }], style: 'antigravity' }), { tools: [tool('lookup', () => (ran++, 'found'))], io: { hostCloses: async () => (asked++, true) } });
  await session.send('go');
  await until(() => ran === 1, 'our tool to run');
  await session.interrupt();
  assert.deepEqual([(await ended(session)).status, asked], ['interrupted', 0]);
});

const KEY = 'provider-key-no-agent-holds';
const { AGENTRUN_TEST_MUSE: MUSE, AGENTRUN_TEST_GROK: GROK, AGENTRUN_TEST_AGY: AGY } = process.env;
const common = (dir) => ({ price: () => 0.001, sessionsDir: dir, env: { PATH: process.env.PATH, LANG: 'C.UTF-8', HOME: scratch() } });
/** A Gemini API whose every answer is `step(body)`'s text. */
async function fakeGemini({ step }) {
  const server = createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    if (req.method !== 'POST') return void res.writeHead(404).end();
    const { text } = await step(JSON.parse(raw));
    if (res.destroyed) return;
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.end(`data: ${JSON.stringify({ candidates: [{ content: { role: 'model', parts: [{ text }] }, finishReason: 'STOP' }], usageMetadata: { promptTokenCount: 1000, candidatesTokenCount: 30, totalTokenCount: 1030 } })}\n\n`);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { url: `http://127.0.0.1:${server.address().port}`, close: () => (server.closeAllConnections(), server.close()) };
}
const REAL = {
  Grok: [GROK, fakeAnthropic, (origin, dir) => grokAdapter({ binary: join(GROK, 'grok'), runtime: join(GROK, 'runtime'), model: 'grok-4.7', provider: { origin, credential: () => KEY }, ...common(dir) })],
  Muse: [MUSE, fakeResponses, (origin, dir) => museAdapter({ binary: MUSE, model: 'muse-spark-1.3', provider: { origin, credential: () => KEY }, ...common(dir) })],
  Antigravity: [AGY, fakeGemini, (origin, dir) => agyAdapter({ binary: AGY, model: AGY_MODELS[0], provider: { origin, credential: () => KEY }, ...common(dir) })],
};
for (const [name, [installed, originOf, adapterOf]] of Object.entries(REAL)) {
  const real = { skip: installed ? false : `${name} is not installed here` };
  if (name === 'Muse') continue; // It holds the stop signals: its rows are below.

  test(`${name}: a stop signal to every process of the machine while the model is asked and the host closes: no end written, and the next opening ends the turn, the message asked again once`, real, async (t) => {
    const asked = [];
    let answers = false;
    const step = async (body) => {
      const text = JSON.stringify(body);
      if (!text.includes('FIRST_MESSAGE')) return { text: 'ASIDE' };
      asked.push(answers);
      return answers ? { text: 'ALL_OF_IT' } : new Promise(() => {});
    };
    const origin = await originOf({ step });
    t.after(() => origin.close());
    const [store, dir, cwd] = [memorySessionStore(), scratch(), scratch()];
    const open = async (io) => openSession(t, undefined, { adapter: adapterOf(origin.url, dir), store, cwd, tools: [tool('echo', () => 'ECHOED')], gate: async () => 'allow', io });
    const first = await open({ hostCloses: async () => true });
    await first.session.send('FIRST_MESSAGE');
    await until(() => asked.length > 0, 'the model to be asked', 60_000);
    const all = stopMachine();
    const from = Date.now();
    const end = await ended(first.session);
    t.diagnostic(`${end.status} after ${Date.now() - from} ms, ${all.length} processes signalled`);
    assert.deepEqual([end.status, end.error, first.session.state], ['interrupted', undefined, 'open_turn']);
    assert.deepEqual(await ends(store), [], 'no end written');
    await first.session.close();
    await until(() => !all.some(alive) && !below().length, 'nothing of it left', 10_000);
    answers = true;
    const second = await open({});
    await second.session.recover();
    const done = await ended(second.session);
    assert.equal(done.status, 'completed', done.error);
    assert.deepEqual([asked.filter((late) => late).length, await ends(store)], [1, ['completed']], 'asked once by the next opening');
    assert.match(second.events.filter((e) => e.type === 'text').map((e) => e.delta).join(''), /ALL_OF_IT/);
    await second.session.close();
    await until(() => !below().length, 'nothing of it left', 10_000);
  });
}

nodeTest('holdStops is true or false, and refused for a command env would read as a variable', () => {
  const base = { id: 'x', command: '/bin/true', declares: { load: false, mcp: 'http' }, billing: { kind: 'plan', maxTurns: 1, maxToolCalls: 0 } };
  assert.deepEqual(recipeProblems({ ...base, holdStops: true }), []);
  assert.deepEqual(recipeProblems({ ...base, command: '/opt/a=b/agent' }), []);
  assert.match(recipeProblems({ ...base, command: '/opt/a=b/agent', holdStops: true }).join(' '), /cannot have holdStops/);
  assert.match(recipeProblems({ ...base, holdStops: 'yes' }).join(' '), /not true or false/);
});

test('an agent started with the stop signals held runs on through each of them, and kill() ends it; without, the first ends it', { skip: process.platform !== 'linux' && 'the stop signals are held on Linux alone' }, async () => {
  const start = (holdStops) => startAgent({ command: '/bin/sleep', args: ['60'], cwd: scratch(), env: {}, holdStops, signal: new AbortController().signal, onUpdate() {}, onPermission: async () => ({ outcome: { outcome: 'cancelled' } }) });
  const [held, plain] = [start(true), start(false)];
  const runs = (agent) => /sleep/.test(field(agent.pid, 'cmdline')) && alive(agent.pid);
  await until(() => field(held.pid, 'comm').trim() === 'sleep' && field(plain.pid, 'comm').trim() === 'sleep', 'both to run');
  for (const signal of STOPS) process.kill(held.pid, signal);
  process.kill(plain.pid, 'SIGTERM');
  assert.equal((await plain.exited).signal, 'SIGTERM');
  await delay(200);
  assert.ok(runs(held));
  held.kill();
  assert.equal((await held.exited).signal, 'SIGKILL');
});

{
  const [, originOf, adapterOf] = REAL.Muse;
  const real = { skip: MUSE ? false : 'Muse is not installed here' };
  /** Muse at work on a message, its model asked and not answering until `answer()`. */
  const atWork = async (t, io) => {
    let asked = 0;
    let answer;
    const answered = new Promise((resolve) => (answer = () => resolve({ text: 'ALL_OF_IT' })));
    const origin = await originOf({ step: async (body) => (JSON.stringify(body).includes('FIRST_MESSAGE') ? (asked++, answered) : { text: 'ASIDE' }) });
    t.after(() => origin.close());
    const [store, dir, cwd] = [memorySessionStore(), scratch(), scratch()];
    const opened = await openSession(t, undefined, { adapter: adapterOf(origin.url, dir), store, cwd, tools: [tool('echo', () => 'ECHOED')], gate: async () => 'allow', io });
    await opened.session.send('FIRST_MESSAGE');
    await until(() => asked > 0, 'the model to be asked', 60_000);
    const all = stopMachine();
    await delay(500);
    assert.ok(all.length > 0 && all.every(alive), 'every process of it runs on');
    return { ...opened, store, answer, asked: () => asked };
  };
  const gone = () => until(() => !below().length, 'nothing of it left', 10_000);

  test('Muse: a stop signal to every process of the machine while the model is asked: the turn goes on to its own end, asked once', real, async (t) => {
    const { session, store, events, answer, asked } = await atWork(t, { hostCloses: async () => true });
    answer();
    const end = await ended(session);
    assert.deepEqual([end.status, asked(), await ends(store)], ['completed', 1, ['completed']]);
    assert.match(events.filter((e) => e.type === 'text').map((e) => e.delta).join(''), /ALL_OF_IT/);
    await session.close();
    await gone();
  });

  test('Muse: its host closing after such a stop ends it, the turn left open for the next opening', real, async (t) => {
    const { session, store } = await atWork(t, { hostCloses: async () => true });
    await session.close();
    await gone();
    assert.deepEqual(await ends(store), [], 'no end written');
    assert.ok(recoveryNote(await stateOf(store)), 'the next opening has a turn to go on with');
  });

  test("Muse: a person's stop after such a stop ends the turn as ever", real, async (t) => {
    let host = 0;
    const { session } = await atWork(t, { hostCloses: async () => (host++, true) });
    await session.interrupt();
    assert.deepEqual([(await ended(session)).status, host], ['interrupted', 0]);
    await session.close();
    await gone();
  });
}
