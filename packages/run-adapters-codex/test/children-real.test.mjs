// Codex's own sub-agents in a hosted session: the actual pinned Codex, its model a scripted fetch behind the local proxy.
// No provider credentials, external network or paid request.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { copyFileSync, mkdtempSync, readFileSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { isDeepStrictEqual } from 'node:util';
import { AppServer } from '../dist/app-server.js';
import { foldSession } from '@parcha/agentrun-kernel/kernel';
import { journalRecords } from '@parcha/agentrun-kernel/process';
import { BROKEN_CALLS } from '@parcha/agentrun-kernel/host';
import { agent, binary, CLASSIC, CODE, kept, lookupBy, outputs, ROOT, skip, spawn, until, words, world } from './children-world.mjs';

/** SIGTERM to each Codex this process started, as a platform sends it to a whole container: how many got it. None where
 *  the machine can't hold a stop signal back from Codex (host/machine.ts holdStops). */
const termCodex = () => {
  if (process.platform !== 'linux' || spawnSync('/usr/bin/env', ['--block-signal=TERM', 'true']).status !== 0) return 0;
  const parents = execFileSync('ps', ['-eo', 'pid=,ppid=']).toString().trim().split('\n').map((row) => row.trim().split(/\s+/).map(Number));
  const under = (pid) => parents.filter(([, parent]) => parent === pid).flatMap(([child]) => [child, ...under(child)]);
  const codex = under(process.pid).filter((pid) => { try { return readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0').includes('app-server'); } catch { return false; } });
  for (const pid of codex) process.kill(pid, 'SIGTERM');
  assert.ok(codex.length > 0, 'a Codex runs');
  return codex.length;
};

for (const [model, through] of [[CODE, 'a script'], [CLASSIC, 'another tool']]) {
  test(`${model}: a tool a sub-agent calls through ${through} is asked about by its own name, as the sub-agent's`, { skip, timeout: 60_000 }, async (t) => {
    const ran = [];
    const tools = [
      { name: 'wake', description: 'Wake the run later.', inputSchema: { type: 'object', properties: { action: { type: 'string' } } }, replay: 'safe', call: async ({ action }) => (ran.push(action), { text: 'woken' }) },
      { name: 'tools_call', description: 'Call a tool by its name.', inputSchema: { type: 'object', properties: { name: { type: 'string' }, args: { type: 'object' } } }, replay: 'safe', nests: true, call: ({ name, args }, { nested }) => nested.call(name, args, 'call') },
    ];
    const call = model === CODE
      ? { type: 'custom_tool_call', name: 'exec', input: "text(await tools.wake({ action: 'set' }))" }
      : { type: 'function_call', name: 'tools_call', arguments: JSON.stringify({ name: 'wake', args: { action: 'set' } }) };
    const w = world(t, model, async (who, k) => (who === ROOT ? [k === 0 ? spawn('child_a') : words(`main ${k}`)] : [k === 0 ? call : words('child done')]), {
      tools,
      gate: async ({ tool, conversation }) => (tool === 'wake' && conversation !== undefined ? { deny: 'The main agent alone.' } : 'allow'),
    });
    const session = await w.open_();
    await session.send('go');
    const end = await session.turnEnd();
    assert.equal(end.status, 'completed', JSON.stringify(end));
    const { id } = w.children().get('child_a');
    assert.deepEqual(w.gated.map(({ tool, conversation }) => [tool, conversation]), [...(model === CODE ? [] : [['tools_call', id]]), ['wake', id]]);
    assert.deepEqual(ran, []);
    assert.match(outputs(w.bodies.filter((one) => one.who !== ROOT).at(-1).body).join(), /The main agent alone/);
    await session.close();
  });
}

for (const model of [CODE, CLASSIC]) {
  test(`${model}: sub-agents are told, gated and booked apart, wake the main thread, and go on after a restart`, { skip, timeout: 120_000 }, async (t) => {
    const w = world(t, model, async (who, k, body) => {
      if (who === ROOT) {
        if (k === 0) return [spawn('child_a'), spawn('child_b')];
        if (body.input.some((item) => JSON.stringify(item).includes('again please')) && !w.bodies.some((b) => b.who !== ROOT && b.again)) {
          if (!w.followed) return ((w.followed = true), [agent('followup_task', { target: '/root/child_a', message: 'once more' })]);
        }
        return [words(`main ${k}`)];
      }
      if (k === 0) return [lookupBy(model, who)];
      return [words(`answer of ${who} ${k}`)];
    });
    const a = await w.open_();
    await a.send('go');
    const ended = await a.turnEnd();
    assert.equal(ended.status, 'completed', JSON.stringify(ended));
    assert.deepEqual(w.ran.toSorted(), ['/root/child_a', '/root/child_b']);
    const kids = w.children();
    assert.deepEqual([...kids.keys()].toSorted(), ['child_a', 'child_b']);
    for (const [title, last] of kids) {
      assert.deepEqual([last.state, last.failed], ['idle', false], title);
      assert.ok(last.callId, 'the call that started it');
      assert.equal(last.parent, undefined);
      const own = w.events.filter((e) => e.conversation === last.id);
      assert.deepEqual(own.map((e) => e.type), ['tool_start', 'tool_end', 'text', 'text_end'], JSON.stringify(own));
      assert.equal(own[2].delta, `answer of /root/${title} 1`);
      assert.equal(w.gated.find((call) => call.args.q === `/root/${title}`).conversation, last.id);
      assert.equal(w.asked.filter((id) => id === last.id).length, 2, 'its requests are booked under it');
    }
    // The main thread had ended before a sub-agent did: it was woken, and read each answer.
    const main = w.bodies.filter((b) => b.who === ROOT).at(-1).body;
    for (const name of ['child_a', 'child_b']) assert.ok(JSON.stringify(main.input).includes(`answer of /root/${name} 1`), `the main thread read ${name}`);
    for (const { who, body } of w.bodies) if (who !== ROOT) assert.ok(JSON.stringify(body).includes('HOST RULES'), 'a sub-agent has the host\'s own instructions');
    await a.close();

    const b = await w.open_();
    assert.equal(b.state, 'idle');
    const before = w.events.length;
    await b.send('again please');
    assert.equal((await b.turnEnd()).status, 'completed');
    const again = w.events.slice(before);
    assert.deepEqual(new Set(again.filter((e) => e.type === 'child').map((e) => e.id)), new Set([kids.get('child_a').id]), 'the same sub-agent goes on');
    const last = w.bodies.filter((one) => one.who === '/root/child_a').at(-1).body;
    assert.ok(JSON.stringify(last.input).includes('answer of /root/child_a 1') && outputs(last).some((o) => o.includes('found')), 'with its history');
    assert.equal(w.ran.length, 2, 'nothing ran again');
    assert.ok(!w.bodies.some((one) => JSON.stringify(one.body.input).includes('interrupted before they finished')), 'nothing was cut, so nothing is said to be');
    await b.close();
  });

  for (const replay of ['never', 'safe']) for (const deploy of [false, true]) test(`${model}, ${replay}: a sub-agent's call waits for its approval${deploy ? ' over a deploy' : ''}, runs once, and the cut sub-agent is named to the main thread`, { skip, timeout: 120_000 }, async (t) => {
    let parked;
    const wasParked = new Promise((resolve) => (parked = resolve));
    const w = world(t, model, async (who, k, body) => {
      if (who === ROOT) {
        if (k === 0) return [spawn('child_a')];
        const told = JSON.stringify(body.input).includes('interrupted before they finished');
        if (told && !w.followed) return ((w.followed = true), [agent('followup_task', { target: '/root/child_a', message: 'go on' })]);
        return told ? [words('all done')] : [agent('wait_agent', { timeout_ms: 60_000 })];
      }
      return k < 2 ? [lookupBy(model, ['x', 'y'][k])] : [words('child done')];
    }, { replay, gate: async () => (parked(), { park: true }) });
    const stop = new AbortController();
    const a = await w.open_(stop.signal);
    await a.send('go');
    await wasParked;
    const { id } = w.children().get('child_a');
    assert.equal(w.gated[0].conversation, id);
    // A runner told to end lets its session go this way; a park, or a claim it lost, by the signal.
    if (deploy) {
      const termed = termCodex();
      t.diagnostic(`SIGTERM sent to ${termed} Codex`);
      if (termed > 0) await new Promise((resolve) => setTimeout(resolve, 300));
      await a.interrupt();
    } else stop.abort();
    await a.turnEnd().catch(() => undefined);
    await a.close();
    assert.deepEqual(w.ran, []);
    assert.ok(!(await kept(w)).some((item) => item?.type === 'turn_aborted'), 'waiting for an approval ends no turn: its call is still to run');

    const b = await w.open_(undefined, async () => 'allow');
    assert.equal(b.state, 'open_turn');
    await b.recover();
    assert.equal((await b.turnEnd()).status, 'completed');
    assert.deepEqual(w.ran, ['x', 'y'], 'the approved call ran once, and its next one after it');
    assert.deepEqual(w.gated.map((call) => call.conversation), [id, id, id]);
    assert.equal(w.gated[0].callId, w.gated[1].callId);
    assert.ok(w.events.some((e) => e.type === 'child' && e.id === id && e.state === 'unknown'), 'it was cut off');
    const main = w.bodies.filter((one) => one.who === ROOT).at(-1).body;
    const notes = main.input.filter((item) => item.role === 'developer' && JSON.stringify(item).includes('interrupted before they finished'));
    assert.equal(notes.length, 1, 'told once');
    assert.match(JSON.stringify(notes[0]), /\/root\/child_a/);
    const child = w.bodies.filter((one) => one.who === '/root/child_a').at(-1).body;
    assert.ok(outputs(child).some((o) => o.includes('found')), 'the sub-agent goes on with its call\'s result');
    await b.close();
    const c = await w.open_();
    await c.send('and then');
    assert.equal((await c.turnEnd()).status, 'completed');
    assert.equal(w.bodies.at(-1).body.input.filter((item) => item.role === 'developer' && JSON.stringify(item).includes('interrupted before they finished')).length, 1, 'never told again');
    await c.close();
  });

  test(`${model}: a stop ends every sub-agent, and nothing of the parent's runs for a forked one`, { skip, timeout: 120_000 }, async (t) => {
    const w = world(t, model, async (who, k) => {
      if (who === ROOT && k === 0) return [lookupBy(model, 'parent')];
      if (who === ROOT && k === 1) return [spawn('child_a', 'all'), spawn('child_b', 'all')];
      if (who === ROOT && !w.stopped) return [agent('wait_agent', { timeout_ms: 60_000 })];
      if (w.stopped) return [words('after')];
      return new Promise(() => {});
    });
    const a = await w.open_();
    await a.send('go');
    await until(() => w.bodies.filter((one) => one.who !== ROOT).length === 2 && [...w.children().values()].filter((c) => c.state === 'running').length === 2);
    await a.interrupt();
    await a.turnEnd().catch(() => undefined);
    await until(() => w.open === 0, 5_000);
    const spent = w.bodies.length;
    w.stopped = true;
    await new Promise((r) => setTimeout(r, 500));
    assert.equal(w.bodies.length, spent, 'nothing is asked after the stop');
    await a.send('what now');
    assert.equal((await a.turnEnd()).status, 'completed');
    assert.deepEqual(w.ran, ['parent'], 'the parent\'s call is not run again for a fork of it');
    const note = w.bodies.at(-1).body.input.filter((item) => item.role === 'developer' && JSON.stringify(item).includes('interrupted before they finished'));
    assert.equal(note.length, 1);
    assert.deepEqual(JSON.stringify(note[0]).match(/\/root\/child_\w/g).toSorted(), ['/root/child_a', '/root/child_b'], 'each is named once, in the order Codex was heard to tell of them');
    await a.close();
  });
}

// The person stopped the run after its process was lost, and then wrote again: the host settles the open turn as stopped.
// A call the lost turn left is answered once, in its own thread, and the message's turn runs none of them.
for (const model of [CODE, CLASSIC]) for (const whose of ['its own', "a sub-agent's"]) for (const [what, says] of [['held', /agentrun: not run: the turn was stopped/g], ['begun', /agentrun: stopped: this call had begun/g]]) for (const lost of model === CODE ? [undefined, 1] : [undefined, 1, 2]) {
  test(`${model}: a turn a person stopped: ${whose} ${what} call is not run by the next message${lost ? `, a process lost again ${lost === 1 ? 'as the turn was settled' : 'between its answer and the end of the turn'}` : ''}`, { skip, timeout: 120_000 }, async (t) => {
    let reached;
    const there = new Promise((resolve) => (reached = resolve));
    const w = world(t, model, async (who, k) => (k > 0 ? [words('done')] : who === ROOT && whose !== 'its own' ? [spawn('child_a')] : [lookupBy(model, 'x')]), {
      replay: 'safe',
      gate: async () => (what === 'held' ? (reached(), { park: true }) : 'allow'),
      call: async (_args, io) => (reached(), new Promise((_, no) => io.signal.addEventListener('abort', () => no(io.signal.reason), { once: true }))),
    });
    const crash = new AbortController();
    const a = await w.open_(crash.signal);
    await a.send('go');
    await there;
    crash.abort();
    await a.turnEnd().catch(() => undefined);
    await a.close();
    const said = async () => (await kept(w)).filter((item) => JSON.stringify(item).match(says)).length;
    const ran = [...w.ran];
    assert.deepEqual(ran, what === 'held' ? [] : ['x']);
    if (lost) {
      // A batch of the log's is two writes: its lines, and that they landed. A script's call has none here.
      let writes;
      w.writer = (one) => ({ ...one, append: async (records) => { if (writes !== undefined && writes++ >= (model === CODE ? 0 : lost)) throw new Error('the process was lost'); return one.append(records); } });
      const cut = await w.open_(undefined, async () => 'allow');
      writes = 0;
      await assert.rejects(cut.settleOpenTurn({ stopped: true }));
      await cut.close().catch(() => undefined);
      w.writer = undefined;
      if (model === CLASSIC) assert.equal(await said(), lost - 1);
    }
    const [asked, gated] = [w.asked.length, w.gated.length];
    const b = await w.open_(undefined, async () => 'allow');
    assert.equal(b.state, 'open_turn', 'still the turn that was stopped');
    await b.settleOpenTurn({ stopped: true });
    await b.send('and now?');
    assert.equal((await b.turnEnd()).status, 'completed');
    await b.close();
    assert.deepEqual([w.ran, w.gated.length - gated, w.asked.length - asked], [ran, 0, 1], 'no call run or asked about, and one request, the message\'s');
    if (model === CLASSIC) assert.equal(await said(), 1, 'answered once');
    const { input } = w.bodies.at(-1).body;
    for (const call of input.filter((item) => /_call$/.test(item.type))) assert.equal(input.filter((item) => item.type === `${call.type}_output` && item.call_id === call.call_id).length, 1, 'each call the provider reads has one output');
  });
}

for (const whose of ['its own', "a sub-agent's"]) {
  test(`a turn that ended any other way: ${whose} held call runs once with the next message, as before`, { skip, timeout: 120_000 }, async (t) => {
    let parked;
    const wasParked = new Promise((resolve) => (parked = resolve));
    const w = world(t, CLASSIC, async (who, k) => (k > 0 ? [words('done')] : who === ROOT && whose !== 'its own' ? [spawn('child_a')] : [lookupBy(CLASSIC, 'x')]), { gate: async () => (parked(), { park: true }) });
    const crash = new AbortController();
    const a = await w.open_(crash.signal);
    await a.send('go');
    await wasParked;
    crash.abort();
    await a.turnEnd().catch(() => undefined);
    await a.close();
    const b = await w.open_(undefined, async () => 'allow');
    await b.settleOpenTurn();
    await b.send('and now?');
    assert.equal((await b.turnEnd()).status, 'completed');
    await b.close();
    assert.deepEqual(w.ran, ['x']);
  });
}

for (const model of [CODE, CLASSIC]) for (const cut of ['after', 'during']) {
  test(`${model}: a sub-agent's action a crash came ${cut} is never done again`, { skip, timeout: 120_000 }, async (t) => {
    let crashed = false;
    let reached;
    const there = new Promise((resolve) => (reached = resolve));
    const w = world(t, model, async (who, k, body) => {
      const told = JSON.stringify(body.input).includes('interrupted before they finished');
      if (who === ROOT) {
        if (k === 0) return [spawn('child_a')];
        if (!crashed) return [agent('wait_agent', { timeout_ms: 60_000 })];
        return told && !w.followed ? ((w.followed = true), [agent('followup_task', { target: '/root/child_a', message: 'go on' })]) : [words('all done')];
      }
      if (k === 0) return [lookupBy(model, 'pay')];
      if (!crashed) return reached(), new Promise(() => {});
      return [words('child done')];
    }, { call: async (_args, io) => (cut === 'after' ? 'paid once' : (reached(), new Promise((_, no) => io.signal.addEventListener('abort', () => no(io.signal.reason), { once: true })))) });
    const stop = new AbortController();
    const a = await w.open_(stop.signal);
    await a.send('go');
    await there;
    crashed = true;
    stop.abort();
    await a.turnEnd().catch(() => undefined);
    await a.close();
    const b = await w.open_();
    await b.recover();
    assert.equal((await b.turnEnd()).status, 'completed');
    assert.deepEqual(w.ran, ['pay']);
    const read = outputs(w.bodies.filter((one) => one.who === '/root/child_a').at(-1).body).join();
    assert.match(read, cut === 'after' ? /paid once/ : /may (or may not )?have taken effect|interrupted/i);
    assert.doesNotMatch(read, /Call it again/);
    await b.close();
  });
}

test("a sub-agent's answer cut before its token count was written gets the count before the sub-agent goes on", { skip, timeout: 120_000 }, async (t) => {
  // Codex writes an answer's token count once its calls are over, and the second call never is.
  // MUTATION: without lostTokenCount in children.ts restore() the stored rollout has no count for that answer.
  let crashed = false;
  let reached;
  const there = new Promise((resolve) => (reached = resolve));
  const w = world(t, CLASSIC, async (who, k, body) => {
    if (who === ROOT) {
      if (k === 0) return [spawn('child_a')];
      if (!crashed) return [agent('wait_agent', { timeout_ms: 60_000 })];
      const told = JSON.stringify(body.input).includes('interrupted before they finished');
      return told && !w.followed ? ((w.followed = true), [agent('followup_task', { target: '/root/child_a', message: 'go on' })]) : [words('all done')];
    }
    return k < 2 ? [lookupBy(CLASSIC, ['x', 'y'][k])] : [words('child done')];
  }, { call: async ({ q }, io) => (q === 'x' ? 'found' : (reached(), new Promise((_, no) => io.signal.addEventListener('abort', () => no(io.signal.reason), { once: true })))) });
  /** The sub-agent's stored rollout, and where in it the lines of a kind are. */
  const stored = async () => {
    const stream = `rollout:${w.children().get('child_a').id}`;
    const lines = journalRecords(foldSession('s1', await w.store.read('s1'))).filter((one) => one.stream === stream).map((one) => JSON.parse(one.data));
    return { lines, at: (kind) => lines.flatMap((line, i) => (line.type === kind || (line.type === 'event_msg' && line.payload.type === kind) ? [i] : [])) };
  };
  const stop = new AbortController();
  const a = await w.open_(stop.signal);
  await a.send('go');
  await there;
  // The call may begin before the answer's usage is in the log.
  await until(async () => (await stored()).at('token_usage_record').length === 2);
  crashed = true;
  stop.abort();
  await a.turnEnd().catch(() => undefined);
  await a.close();
  const before = await stored();
  const cut = before.at('token_usage_record')[1];
  assert.equal(before.at('token_usage_record').length, 2);
  assert.deepEqual(before.at('token_count').filter((i) => i > cut), [], 'Codex had not written the count when it was stopped');

  const b = await w.open_();
  await b.recover();
  assert.equal((await b.turnEnd()).status, 'completed');
  await b.close();
  const { lines, at } = await stored();
  const [began] = at('task_started').filter((i) => i > cut);
  const [next] = at('token_usage_record').filter((i) => i > cut);
  assert.ok(began < next, 'the sub-agent went on, and answered again');
  const counts = at('token_count').filter((i) => i > cut && i < next);
  assert.equal(counts.length, 1, 'one token_count for the answer that was cut');
  assert.ok(counts[0] < began, 'before anything of its next answer');
  const { usage, thread_token_usage: total } = lines[cut].payload;
  assert.notDeepEqual(usage, total, 'the two can be told apart');
  const { info } = lines[counts[0]].payload;
  assert.deepEqual(info.last_token_usage, usage);
  assert.deepEqual(info.total_token_usage, total);
});

test('a message that comes while the main thread rests reaches it, and the turn ends after its sub-agent', { skip, timeout: 60_000 }, async (t) => {
  let finish;
  const work = new Promise((resolve) => (finish = resolve));
  const w = world(t, CLASSIC, async (who, k, body) => {
    if (who !== ROOT) return await work, [words('child done')];
    if (k === 0) return [spawn('child_a')];
    if (JSON.stringify(body.input.at(-1)).includes('hurry')) return [words('told it')];
    return [words(JSON.stringify(body.input).includes('child done') ? 'all in' : 'waiting')];
  });
  const a = await w.open_();
  const main = () => w.events.filter((e) => e.type === 'text' && e.conversation === undefined).map((e) => e.delta);
  await a.send('go');
  try {
    // The main thread emits text_end when its turn completes while a sub-agent still works.
    await until(function mainThreadRests() {
      return main().includes('waiting') && w.events.some((e) => e.type === 'text_end' && e.conversation === undefined);
    });
    await a.steer('hurry');
    await until(function mainThreadReadHurry() { return main().includes('told it'); });
  } finally {
    finish();
  }
  assert.equal((await a.turnEnd()).status, 'completed');
  assert.deepEqual(main(), ['waiting', 'told it', 'all in']);
  assert.equal(w.events.filter((e) => e.type === 'turn_end').length, 1);
  assert.equal(w.events.at(-1).type, 'turn_end');
  await a.close();
});

test("a message that comes as the main thread's turn ends, before that end is heard, reaches it while its sub-agent works", { skip, timeout: 60_000 }, async (t) => {
  let finish, sent;
  const work = new Promise((resolve) => (finish = resolve));
  const w = world(t, CLASSIC, async (who, k, body) => {
    if (who !== ROOT) return await work, [words('child done')];
    if (k === 0) return [spawn('child_a')];
    const said = JSON.stringify(body.input);
    return [words(said.includes('child done') ? 'all in' : said.includes('hurry') ? 'told it' : 'waiting')];
  });
  const a = await w.open_();
  // This process stands still while Codex ends the turn: the message leaves for a turn that is over.
  const push = w.events.push.bind(w.events);
  w.events.push = (event) => {
    if (event.type === 'text' && event.delta === 'waiting') {
      for (const end = Date.now() + 700; Date.now() < end;);
      sent = a.steer('hurry');
    }
    return push(event);
  };
  await a.send('go');
  const main = () => w.events.filter((e) => e.type === 'text' && e.conversation === undefined).map((e) => e.delta);
  try {
    await until(() => main().includes('told it'), 15_000);
    assert.equal(w.children().get('child_a').state, 'running', 'its sub-agent works still');
  } finally {
    finish();
  }
  await sent;
  assert.equal((await a.turnEnd()).status, 'completed');
  assert.deepEqual(main(), ['waiting', 'told it', 'all in']);
  assert.equal(w.events.filter((e) => e.type === 'turn_end').length, 1);
  await a.close();
});

for (const model of [CLASSIC, CODE]) test(`${model}: a turn whose main thread rests has not ended for its terminals until its sub-agent has`, { skip, timeout: 60_000 }, async (t) => {
  let finish;
  const work = new Promise((resolve) => (finish = resolve));
  const w = world(t, model, async (who, k, body) => {
    if (who !== ROOT) return await work, [words('child done')];
    if (k === 0) return [spawn('child_a')];
    const said = JSON.stringify(body.input);
    return [words(said.includes('child done') ? 'all in' : said.includes('hurry') ? 'told it' : 'waiting')];
  }, { attach: { graceMs: 200 } });
  const a = await w.open_();
  const ends = [];
  let joined = false;
  const tui = a.attach({ send: (m) => void (m.id === 1 ? (joined = true) : m.method === 'turn/completed' && ends.push([a.turning, a.ending])) }, { submit: async () => {}, interrupt: async () => {} });
  tui.receive({ id: 1, method: 'thread/resume', params: {} });
  await until(() => joined);
  const says = (text) => until(() => w.events.some((e) => e.type === 'text' && e.delta === text));
  await a.send('go');
  await says('waiting');
  await until(() => ends.length === 1);
  await a.steer('hurry');
  await says('told it');
  await until(() => ends.length === 2);
  // It is told once its record is in the log; that it works is known from its start.
  await until(() => w.children().get('child_a'));
  assert.equal(w.children().get('child_a').state, 'running');
  assert.deepEqual([a.turning, a.ending], [true, false], 'a stop is this turn\'s, and so is a message');
  finish();
  assert.equal((await a.turnEnd()).status, 'completed');
  assert.deepEqual([a.turning, a.ending], [false, true]);
  assert.deepEqual(ends.slice(0, 2), [[true, false], [true, false]], 'as each terminal is told that the main thread rests');
  tui.close();
  await a.close();
});

for (const taken of [true, false]) test(`a message sent while the main thread rests, then a stop: ${taken ? 'one the main thread was asked with is said taken and stays' : 'one it was not asked with is not said taken and is gone'}, and it is never given to the sub-agent`, { skip, timeout: 60_000 }, async (t) => {
  const has = (one) => JSON.stringify(one.body.input).includes('hurry');
  const w = world(t, CLASSIC, async (who, k, body) => {
    if (w.stopped) return [words('after')];
    if (who !== ROOT) return new Promise(() => {});
    if (k === 0) return [spawn('child_a')];
    return JSON.stringify(body.input).includes('hurry') ? new Promise(() => {}) : [words('waiting')];
  });
  const a = await w.open_();
  await a.send('go');
  await until(() => w.events.some((e) => e.type === 'text' && e.delta === 'waiting') && w.bodies.some((one) => one.who !== ROOT));
  await new Promise((r) => setTimeout(r, 300));
  const placed = a.steer('hurry', 'late');
  if (taken) await until(() => w.bodies.some((one) => one.who === ROOT && has(one)));
  await a.interrupt();
  await Promise.allSettled([placed, a.turnEnd()]);
  await until(() => w.open === 0, 5_000);
  w.stopped = true;
  // As the runner goes on after a stop: the stopped turn is settled, then the next message is sent.
  await a.settleOpenTurn();
  await a.send('what now');
  assert.equal((await a.turnEnd()).status, 'completed');
  // Read once the next turn is over: a message may be said taken after the stop.
  const said = w.events.filter((e) => e.type === 'message_taken' && e.ids.includes('late')).length;
  t.diagnostic(JSON.stringify({ taken, said, main: w.bodies.filter((one) => one.who === ROOT && has(one)).length }));
  const next = JSON.stringify(w.bodies.at(-1).body.input).split('hurry').length - 1;
  assert.equal(next, said, 'in the next request exactly when it was said to be taken');
  if (taken) assert.equal(said, 1);
  assert.equal(w.bodies.filter((one) => one.who !== ROOT && has(one)).length, 0, 'the sub-agent never had it');
  await a.close();
});

test('an attached terminal lists the sub-agents, follows and reads each, and can send them nothing', { skip, timeout: 60_000 }, async (t) => {
  let finish;
  const work = new Promise((resolve) => (finish = resolve));
  const w = world(t, CLASSIC, async (who, k, body) => {
    if (who !== ROOT) return await work, [words('child done')];
    return k === 0 ? [spawn('child_a')] : [words(JSON.stringify(body.input).includes('child done') ? 'all in' : 'waiting')];
  }, { attach: { graceMs: 200 } });
  const a = await w.open_();
  const got = [];
  const answers = new Map();
  let n = 0, stops = 0;
  const tui = a.attach({ send: (m) => (got.push(m), answers.get(m.id)?.(m)) }, { submit: (text, id) => a.send(text, { id }), interrupt: async () => { stops += 1; } });
  const ask = (method, params = {}) => new Promise((resolve) => (answers.set(++n, resolve), tui.receive({ id: n, method, params })));
  const root = (await ask('thread/resume')).result.thread.id;
  await ask('turn/start', { input: [{ type: 'text', text: 'go' }] });
  await until(() => w.events.some((e) => e.type === 'text' && e.delta === 'waiting'));
  await until(() => w.children().get('child_a'));
  const { id } = w.children().get('child_a');
  for (const filter of [{ ancestorThreadId: root }, { parentThreadId: root }, { sourceKinds: ['subAgentThreadSpawn'] }]) assert.deepEqual((await ask('thread/list', filter)).result.data.map((one) => one.id), [id]);
  assert.deepEqual((await ask('thread/list', { parentThreadId: id })).result.data, []);
  assert.equal((await ask('thread/resume', { threadId: id })).result.thread.id, id);
  const input = [{ type: 'text', text: 'for the child' }];
  for (const [method, params] of [['turn/start', { input }], ['turn/steer', { input }], ['turn/interrupt', {}]]) assert.match((await ask(method, { ...params, threadId: id })).error.message, /sub-agent takes its work/);
  // A terminal leaves a sub-agent's thread as it shows another, and resumes it as it comes back.
  await ask('thread/unsubscribe', { threadId: id });
  assert.equal((await ask('thread/resume', { threadId: id })).result.thread.id, id);
  finish();
  assert.equal((await a.turnEnd()).status, 'completed');
  assert.equal(stops, 0);
  await until(() => got.some((m) => m.method === 'item/completed' && m.params.threadId === id && m.params.item.text === 'child done'));
  await until(() => got.some((m) => m.method === 'item/completed' && m.params.threadId === root && m.params.item.text === 'all in'));
  assert.match((await ask('thread/resume', { threadId: id })).error.message, /not working now/);
  assert.ok(JSON.stringify((await ask('thread/read', { threadId: id, includeTurns: true })).result.thread.turns).includes('child done'));
  assert.ok(!JSON.stringify(w.bodies.map((b) => b.body)).includes('for the child'));
  tui.close();
  await a.close();
});

for (const linked of [false, true]) test(`every folder of the session's own in what a terminal is sent${linked ? ', the run\'s reached by a link,' : ''} has a name for the front, and a path sent back opens nothing else`, { skip, timeout: 60_000 }, async (t) => {
  const link = join(tmpdir(), `agentrun-codex-link-${randomUUID()}`);
  const real = mkdtempSync(join(tmpdir(), 'agentrun-codex-linked-'));
  symlinkSync(real, link);
  t.after(() => [link, real].forEach((path) => rmSync(path, { recursive: true, force: true })));
  let finish;
  const work = new Promise((resolve) => (finish = resolve));
  const w = world(t, CLASSIC, async (who, k) => (who !== ROOT ? (await work, [words('child done')]) : k === 0 ? [spawn('child_a')] : [words('waiting')]), { attach: { graceMs: 200 }, ...(linked ? { more: { sessionsDir: link } } : {}) });
  const a = await w.open_();
  const got = [];
  const answers = new Map();
  let n = 0;
  const tui = a.attach({ send: (m) => (got.push(m), answers.get(m.id)?.(m)) }, { submit: (text, id) => a.send(text, { id }), interrupt: async () => {} });
  const ask = (method, params = {}) => new Promise((resolve) => (answers.set(++n, resolve), tui.receive({ id: n, method, params })));
  const home = (await ask('initialize', { clientInfo: { name: 'a-terminal', version: '1' } })).result.codexHome;
  const { thread } = (await ask('thread/resume')).result;
  // The front learns the work folder from the thread's answers (sessionFolderOf), its resolved path among them.
  const names = new Map([...a.folders(), [thread.cwd, '/workspace'], [(await ask('thread/read')).result.thread.cwd, '/workspace']]);
  assert.equal(names.get(home), '/workspace/.codex');
  assert.ok(thread.path.startsWith(`${home}/`), thread.path);
  await ask('turn/start', { input: [{ type: 'text', text: 'go' }] });
  await until(() => w.events.some((e) => e.type === 'text' && e.delta === 'waiting'));
  await until(() => w.children().get('child_a'));
  const { id } = w.children().get('child_a');
  for (const method of ['thread/list', 'thread/read', 'thread/turns/list', 'thread/items/list', 'thread/loaded/list', 'config/read', 'mcpServerStatus/list', 'skills/list', 'model/list']) await ask(method);
  await ask('thread/list', { parentThreadId: thread.id });
  await ask('thread/resume', { threadId: id });
  await ask('thread/read', { threadId: id, includeTurns: true });
  // A goal, and any method that would open a file by its name, is not offered.
  for (const method of ['thread/goal/set', 'thread/goal/get', 'fs/readFile']) assert.match((await ask(method, { path: thread.path })).error.message, /not offered/);
  // The name it was told, another thread's, one that leaves the folder and one that is there: each is the run's thread.
  for (const path of [thread.path, thread.path.replaceAll(thread.id, id), '/workspace/.codex/../../etc/passwd', '/etc/passwd']) {
    for (const method of ['thread/resume', 'thread/read']) assert.equal((await ask(method, { path, cwd: '/etc' })).result.thread.id, thread.id, `${method} ${path}`);
  }
  assert.equal((await ask('thread/resume', { path: thread.path, excludeTurns: true })).result.thread.path, thread.path, 'the same name each time');
  // What is left of a text once each folder with a name is taken out of it.
  const known = [...names.keys()].sort((one, other) => other.length - one.length);
  const left = (text) => known.reduce((rest, folder) => rest.replaceAll(folder, ''), text);
  const folders = linked ? [link, real] : [w.dir];
  const named = (value, at = '') => (typeof value === 'string' ? (folders.some((folder) => left(value).includes(folder)) ? [`${at}: ${value}`] : []) : value && typeof value === 'object' ? Object.entries(value).flatMap(([key, one]) => [...(folders.some((folder) => left(key).includes(folder)) ? [`${at} key ${key}`] : []), ...named(one, `${at}.${key}`)]) : []);
  assert.deepEqual(got.flatMap((m) => named(m, m.method ?? 'answer')), [], "no folder without a name");
  finish();
  await a.turnEnd();
  await a.close();
});

test('Esc in an attached terminal stops the main thread alone, which takes a message while its sub-agent works', { skip, timeout: 60_000 }, async (t) => {
  let finish;
  const work = new Promise((resolve) => (finish = resolve));
  const w = world(t, CLASSIC, async (who, k, body) => {
    if (who !== ROOT) return await work, [words('child done')];
    if (k === 0) return [spawn('child_a')];
    const said = JSON.stringify(body.input);
    return said.includes('child done') ? [words('all in')] : said.includes('typed') ? [words('told it')] : new Promise(() => {});
  }, { attach: { graceMs: 200 } });
  const a = await w.open_();
  const answers = new Map();
  const ended = [];
  let n = 0, stops = 0;
  const tui = a.attach({ send: (m) => (m.method === 'turn/completed' && ended.push(m.params.turn.id), answers.get(m.id)?.(m)) }, { submit: (text, id) => (text === 'go' ? a.send(text, { id }) : a.steer(text, id)), interrupt: async () => { stops += 1; } });
  const ask = (method, params = {}) => new Promise((resolve) => (answers.set(++n, resolve), tui.receive({ id: n, method, params })));
  const say = (text) => ask('turn/start', { input: [{ type: 'text', text }] });
  const threadId = (await ask('thread/resume')).result.thread.id;
  const turnId = (await say('go')).result.turn.id;
  // Esc stops the main thread alone once the session knows that a sub-agent works.
  await until(() => w.bodies.filter((b) => b.who === ROOT).length === 2 && w.bodies.some((b) => b.who !== ROOT) && w.children().get('child_a'));
  assert.deepEqual((await ask('turn/interrupt', { threadId, turnId })).result, {});
  // The next message is typed once the terminal is told the stopped turn is over.
  await until(() => ended.includes(turnId));
  await new Promise((r) => setTimeout(r, 500));
  assert.equal(w.children().get('child_a').state, 'running');
  assert.ok((await say('typed')).result.turn.id, 'the terminal is told its turn started');
  await until(() => w.events.some((e) => e.type === 'text' && e.delta === 'told it'));
  await until(() => w.events.at(-1).type === 'text_end' && w.events.at(-1).conversation === undefined);
  finish();
  assert.equal((await a.turnEnd()).status, 'completed');
  assert.ok(w.events.some((e) => e.type === 'text' && e.delta === 'all in'));
  assert.equal(stops, 0);
  tui.close();
  await a.close();
});

for (const model of [CODE, CLASSIC]) test(`${model}: a sub-agent whose answer is cut at the output limit is not paid for again: its turn ends, its parent hears, and it goes on when asked`, { skip, timeout: 60_000 }, async (t) => {
  const w = world(t, model, async (who, k) => {
    if (who !== ROOT) return k === 0 ? Object.assign([words('half an ans')], { cut: true }) : [words('whole')];
    return [[spawn('child_a')], [agent('wait_agent', { timeout_ms: 20_000 })], [agent('followup_task', { target: 'child_a', message: 'go on' })], [agent('wait_agent', { timeout_ms: 20_000 })]][k] ?? [words('done')];
  });
  const a = await w.open_();
  await a.send('go');
  assert.equal((await a.turnEnd()).status, 'completed');
  assert.equal(w.bodies.filter((one) => one.who !== ROOT).length, 2, 'the cut answer, and the work it was sent after');
  assert.equal(w.asked.filter((id) => id !== undefined).length, 2, 'no other request is admitted');
  await a.close();
});

for (const model of [CODE, CLASSIC]) test(`${model}: a sub-agent's call that waits as the main thread's answer is cut at the output limit is not run, nor with the next message`, { skip, timeout: 60_000 }, async (t) => {
  const w = world(t, model, async (who, k) => {
    if (w.next) return [words('done')];
    if (who !== ROOT) return [lookupBy(model, 'x')];
    if (k === 0) return [spawn('child_a')];
    await until(() => w.gated.length > 0);
    return Object.assign([words('half an ans')], { cut: true });
  }, { gate: async () => (await until(() => w.children().get('child_a')?.state === 'idle'), 'allow') });
  const a = await w.open_();
  await a.send('go');
  await a.turnEnd();
  await a.close();
  w.next = true;
  const b = await w.open_();
  await b.send('and then');
  assert.equal((await b.turnEnd()).status, 'completed');
  assert.deepEqual([w.ran, w.gated.length], [[], 1]);
  const ends = (await kept(w)).filter((item) => /_call_output$/.test(item?.type) && !JSON.stringify(item.output).includes('task_name'));
  assert.equal(ends.length, 1, 'the call is answered once');
  await b.close();
});

for (const model of [CODE, CLASSIC]) test(`${model}: the turn does not end before the main thread is asked with its sub-agent's answer, however late Codex is heard`, { skip, timeout: 60_000 }, async (t) => {
  const w = world(t, model, async (who, k) => {
    if (who === ROOT) return k === 0 ? [spawn('child_a')] : [words(`main ${k}`)];
    // The main thread rests by now.
    await until(() => w.events.some((e) => e.type === 'text' && e.delta === 'main 1'));
    await new Promise((r) => setTimeout(r, 300));
    // This process stands still while the sub-agent ends and Codex wakes the main thread: the file is read first.
    setTimeout(() => { for (const end = Date.now() + 1_500; Date.now() < end;); }, 20);
    return [words('found by child_a')];
  });
  const a = await w.open_();
  await a.send('go');
  assert.equal((await a.turnEnd()).status, 'completed');
  const last = w.bodies.at(-1);
  assert.ok(last.who === ROOT && JSON.stringify(last.body.input).includes('found by child_a'), 'the main thread read it in this turn');
  await a.close();
});

test('with sub-agents off, none is offered', { skip, timeout: 60_000 }, async (t) => {
  for (const model of [CODE, CLASSIC]) {
    const w = world(t, model, async () => [words('done')], { subagents: null });
    const a = await w.open_();
    await a.send('go');
    assert.equal((await a.turnEnd()).status, 'completed');
    assert.ok(!JSON.stringify(w.bodies).includes('spawn_agent'));
    await a.close();
  }
});

test("a sub-agent's script the host did not run fails the turn, naming the host", { skip, timeout: 60_000 }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'agentrun-codex-no-host-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  // Codex starts its host from its own directory: this one has none by the time a script needs it.
  const host = join(dir, 'codex-code-mode-host');
  copyFileSync(binary.path, join(dir, 'codex'));
  copyFileSync(join(dirname(binary.path), 'codex-code-mode-host'), host);
  const w = world(t, CODE, async (who, k) => {
    if (who !== ROOT) return k === 0 ? (rmSync(host), [lookupBy(CODE, 'x')]) : [words('I could not')];
    return k === 0 ? [spawn('child_a')] : [words('all is well')];
  }, { more: { binary: { path: join(dir, 'codex') }, codeModeHostJail: { mode: 'off' } } });
  const a = await w.open_();
  await a.send('go');
  const end = await a.turnEnd();
  // What ran stands beside the status: a script that did run would make any other end right.
  assert.deepEqual([end.status, w.ran], ['failed', []], JSON.stringify(end));
  assert.match(end.error, /codex-code-mode-host did not run the model's script/);
  assert.equal(w.open, 0);
  await a.close();
});

test("a sub-agent the main thread interrupts in a script fails nothing", { skip, timeout: 60_000 }, async (t) => {
  let calling;
  const called = new Promise((resolve) => (calling = resolve));
  // The call is answered only after the interrupt, however slow the machine: answered before it, the script would end and
  // the interrupt could come between two scripts, with none to stop.
  const w = world(t, CODE, async (who, k) => {
    if (who !== ROOT) return [lookupBy(CODE, 'x')];
    return k === 0 ? [spawn('child_a')] : k === 1 ? (await called, [agent('interrupt_agent', { target: '/root/child_a' })]) : [words('stopped it')];
  }, { replay: 'safe', call: async () => (calling(), await until(() => w.children().get('child_a')?.state === 'idle'), 'late') });
  const a = await w.open_();
  await a.send('go');
  const end = await a.turnEnd();
  assert.equal(end.status, 'completed', JSON.stringify(end));
  assert.equal(w.children().get('child_a').state, 'idle');
  // Codex gives a stopped script a short while to write its own end, and on a slow machine drops it: the turn's end is always written.
  await until(async () => (await kept(w)).some((item) => item?.type === 'turn_aborted'));
  await a.close();
});

for (const model of [CODE, CLASSIC]) {
  test(`${model}: a call of a sub-agent still waiting to run when it is interrupted is not run`, { skip, timeout: 60_000 }, async (t) => {
    let calling;
    const called = new Promise((resolve) => (calling = resolve));
    // The interrupt comes once Codex has asked for both calls, however slow the machine: before that, Codex drops the second
    // one itself, and there is no call waiting.
    const asked = t.mock.method(AppServer.prototype, 'answer').mock;
    const both = () => asked.calls.filter((one) => one.arguments[0].method === 'item/tool/call').length === 2;
    // Both calls are on record too: a script's second one can have reached us and not yet be in the log.
    const inLog = async () => {
      await until(async () => {
        const records = journalRecords(foldSession('s1', await w.store.read('s1')));
        const made = records.flatMap(({ stream, data }) => {
          if (model === CODE) return stream.startsWith('codex.nested:') && data.tool === 'lookup' ? [data.args.q] : [];
          const item = stream.startsWith('rollout:') ? JSON.parse(data).payload : undefined;
          return item?.type === 'function_call' && item.name === 'lookup' ? [JSON.parse(item.arguments).q] : [];
        });
        return made.includes('x') && made.includes('y');
      });
    };
    const w = world(t, model, async (who, k) => {
      if (who !== ROOT) return model === CODE ? [{ type: 'custom_tool_call', name: 'exec', input: 'await Promise.all([tools.lookup({ q: "x" }), tools.lookup({ q: "y" })])' }] : [lookupBy(model, 'x'), lookupBy(model, 'y')];
      return k === 0 ? [spawn('child_a')] : k === 1 ? (await called, await until(both), await inLog(), [agent('interrupt_agent', { target: '/root/child_a' })]) : [words('stopped it')];
    }, { call: async () => (calling(), await until(() => w.children().get('child_a')?.state === 'idle'), 'late') });
    const a = await w.open_();
    await a.send('go');
    assert.equal((await a.turnEnd()).status, 'completed');
    await until(async () => (await w.store.read('s1')).some((r) => JSON.stringify(r).includes("before the call's turn to run came")));
    assert.equal(w.ran.length, 1, 'the one that ran when it was interrupted');
    await a.close();
  });
}

test('a call of a sub-agent interrupted while the gate looks at it is not run', { skip, timeout: 60_000 }, async (t) => {
  let asking, answered;
  const asked = new Promise((resolve) => (asking = resolve));
  const w = world(t, CLASSIC, async (who, k) => {
    if (who !== ROOT) return [lookupBy(CLASSIC, 'x')];
    return k === 0 ? [spawn('child_a')] : k === 1 ? (await asked, [agent('interrupt_agent', { target: '/root/child_a' })]) : (await until(() => answered), [words('stopped it')]);
  }, { gate: async () => (asking(), await until(() => w.children().get('child_a')?.state === 'idle'), setTimeout(() => (answered = true), 200), 'allow') });
  const a = await w.open_();
  await a.send('go');
  assert.equal((await a.turnEnd()).status, 'completed');
  assert.deepEqual([w.gated.length, w.ran, w.children().get('child_a').failed], [1, [], true]);
  await a.close();
});

/** The rollouts are not read by themselves (harness.ts ROLLOUT_LOOK_MS) until `on`: the log holds what a call, an interrupt or a turn's
 *  end put there, in that order on every machine. The returned count shows that a look was held back. */
const noLooks = (t) => {
  const every = globalThis.setInterval;
  const looks = { held: 0 };
  t.mock.method(globalThis, 'setInterval', (work, ms, ...args) => every(ms === 200 ? (looks.held++, () => looks.on && work()) : work, ms, ...args));
  return looks;
};

test('no call of an interrupted sub-agent runs after a crash', { skip, timeout: 60_000 }, async (t) => {
  const looks = noLooks(t);
  let calling;
  const called = new Promise((resolve) => (calling = resolve));
  const lookups = async () => (await kept(w)).flatMap((item) => (item?.type === 'function_call' && item.name === 'lookup' ? [item.call_id] : []));
  const w = world(t, CLASSIC, async (who, k) => {
    if (w.crashed) return [words('done')];
    if (who !== ROOT) return [lookupBy(CLASSIC, 'x'), lookupBy(CLASSIC, 'y')];
    return k === 0 ? [spawn('child_a')] : k === 1 ? (await called, await until(async () => (await lookups()).length === 2), [agent('interrupt_agent', { target: '/root/child_a' })]) : new Promise(() => {});
  }, { replay: 'safe', call: (_args, { signal }) => (w.crashed ? 'again' : (calling(), new Promise((_, no) => signal.addEventListener('abort', () => no(signal.reason), { once: true })))) });
  const stop = new AbortController();
  const a = await w.open_(stop.signal);
  await a.send('go');
  await until(() => w.children().get('child_a')?.state === 'idle');
  assert.ok(looks.held > 0, 'the look is held back');
  // The crash comes once the log holds the end of both calls, or of their turn. One before that finds a sub-agent still at work, and its calls go on.
  // What Codex writes after the one read at the turn's end comes in with the next look.
  looks.on = true;
  await until(async () => {
    const [items, calls] = [await kept(w), await lookups()];
    return items.some((item) => item?.type === 'turn_aborted') || calls.every((id) => items.some((item) => item?.type === 'function_call_output' && item.call_id === id));
  });
  w.crashed = true;
  stop.abort();
  await a.turnEnd().catch(() => undefined);
  await a.close();
  const b = await w.open_();
  await b.recover();
  assert.equal((await b.turnEnd()).status, 'completed');
  assert.equal(w.ran.length, 1, 'the one that ran before the crash');
  await b.close();
});

/** The log of `w` as a crash leaves it at the first record after which `there` holds of its rollout lines. */
const logOf = (records) => {
  const state = foldSession('s1', records);
  return { state, lines: journalRecords(state).flatMap(({ stream, data }) => (stream.startsWith('rollout:') ? [data] : [])) };
};
const cutWhere = async (w, there) => {
  const records = await w.store.read('s1');
  const n = records.findIndex((_, i) => { const { state, lines } = logOf(records.slice(0, i + 1)); return there(lines, state); }) + 1;
  assert.ok(n > 0, 'the log holds it');
  return { records: records.slice(0, n), lines: logOf(records.slice(0, n)).lines };
};
const interruptedIn = (lines) => lines.some((line) => line.includes('"kind":"interrupted"'));
/** The log of `w` as a crash leaves it when one thread's lines had not all come into it. `short` 'main': the main thread's from
 *  its word of the interrupt on; 'call': from its call that interrupts on; 'child': the sub-agent's from its own end of a call or
 *  of the turn on, or from that word on if it is stamped earlier. Codex writes each thread's file by itself, so either can come first. */
const cutAtWord = async (w, short) => {
  const records = structuredClone(await w.store.read('s1'));
  const others = new Set([...w.children().values()].map(({ id }) => `rollout:${id}`));
  const child = `rollout:${w.children().get('child_a').id}`;
  const isMain = (stream) => stream.startsWith('rollout:') && !others.has(stream);
  const ends = journalRecords(foldSession('s1', records)).filter(({ stream, data }) => (stream === child ? /"turn_aborted"|_call_output"/.test(data) : isMain(stream) && interruptedIn([data])));
  const at = ends.map(({ data }) => JSON.parse(data).timestamp).toSorted()[0];
  // The main thread's by place: its call and its word can have one timestamp.
  let over = false;
  const gone = ({ data }) => (over ||= short === 'call' ? data.includes('"interrupt_agent"') : interruptedIn([data]));
  for (const { data } of records) for (const [stream, rollout] of Object.entries(data?.input?.streams ?? {})) {
    if (short === 'child' ? stream === child : isMain(stream)) rollout.entries = rollout.entries.filter((one) => (short === 'child' ? JSON.parse(one.data).timestamp < at : !gone(one)));
  }
  return { records, lines: journalRecords(foldSession('s1', records)).flatMap(({ stream, data }) => (stream.startsWith('rollout:') ? [data] : [])) };
};
const CUT = { main: ", its own end in the log before the main thread's word", call: ", its own end in the log before the main thread's call" };

for (const [model, replay] of [[CLASSIC, 'never'], [CLASSIC, 'safe'], [CODE, 'never']]) {
  for (const [more, short] of [[false, 'child'], [false, 'main'], [false, 'call'], [true]]) {
    test(`${model}, ${replay}: a restart ${more ? 'goes on with the calls of a sub-agent given new work after' : 'runs no open call of a sub-agent after'} the main thread interrupted it${CUT[short] ?? ''}`, { skip, timeout: 60_000 }, async (t) => {
      const looks = noLooks(t);
      const inLog = (q) => async () => JSON.stringify(await kept(w)).includes(q);
      const script = async (who, k) => {
        if (who === '/root/child_b') return [words('b is done')];
        if (who !== ROOT) return w.more ? [lookupBy(model, 'new-x'), lookupBy(model, 'new-y')] : [lookupBy(model, 'old-x'), lookupBy(model, 'old-y')];
        if (k === 0) return [spawn('child_a'), ...(short === 'call' ? [spawn('child_b')] : [])];
        if (k === 1) return await until(() => w.ran.length > 0 && (short !== 'call' || w.children().get('child_b')?.state === 'idle')), await until(inLog('old-y')), [agent('interrupt_agent', { target: '/root/child_a' })];
        if (k === 2 && more) return (w.more = true), [agent('followup_task', { target: '/root/child_a', message: 'go on' })];
        return new Promise(() => {});
      };
      const w = world(t, model, script, { replay, call: (_args, { signal }) => new Promise((_, no) => signal.addEventListener('abort', () => no(signal.reason), { once: true })) });
      const stop = new AbortController();
      const a = await w.open_(stop.signal);
      await a.send('go');
      await until(more ? inLog('new-y') : inLog('"turn_aborted"'));
      // The main thread's own file may be behind.
      looks.on = true;
      await until(async () => {
        const lines = (await kept(w)).map((item) => JSON.stringify(item));
        return interruptedIn(lines) && lines.some((line) => line.includes(more ? 'new-y' : '"turn_aborted"'));
      });
      assert.ok(looks.held > 0, 'the look is held back');
      const { records, lines } = await (more ? cutWhere(w, (all) => interruptedIn(all) && all.some((line) => line.includes('new-y'))) : cutAtWord(w, short));
      stop.abort();
      await a.turnEnd().catch(() => undefined);
      await a.close();
      assert.deepEqual([interruptedIn(lines), lines.some((line) => line.includes('"turn_aborted"'))], [short !== 'main' && short !== 'call', short !== 'child'], 'who said it');

      const b = world(t, model, async () => [words('done')], { replay });
      await (await b.store.open('s1')).append(records);
      const again = await b.open_();
      await again.recover();
      assert.equal((await again.turnEnd()).status, 'completed');
      await again.close();
      assert.ok(!b.ran.some((q) => q.startsWith('old')), 'none of the interrupted work');
      if (!more) {
        const told = (one) => one.body.input.filter((item) => item.role === 'developer' && JSON.stringify(item).includes('interrupted before they finished'));
        const last = JSON.stringify(b.bodies.at(-1).body.input);
        // Its call is in the log: the answer to that call says it, and nothing else does.
        if (short === 'main') assert.match(last, /the session stopped while this call ran. It may have taken effect: check list_agents/, 'the main thread hears of it');
        else assert.match(last, /interrupted before they finished, and are not running now: \/root\/child_a\. /, 'the main thread hears of it');
        if (short === 'call') assert.match(last, /finished, and their last answer did not reach you: \/root\/child_b\./, 'one that ended well is not called interrupted');
        const once = short === 'main' ? 0 : 1;
        assert.equal(told(b.bodies.at(-1)).length, once, 'told once');
        const c = await b.open_();
        await c.send('and then');
        assert.equal((await c.turnEnd()).status, 'completed');
        await c.close();
        assert.equal(told(b.bodies.at(-1)).length, once, 'and not again after another restart');
        assert.ok(b.bodies.every((one) => one.who === ROOT), 'no sub-agent is asked for anything');
        assert.deepEqual(b.ran, [], 'no call runs');
      }
      if (model === CLASSIC) {
        assert.equal(b.ran.includes('new-y'), more);
        const answered = (await kept(b)).filter((item) => item?.type === 'function_call_output' && /agentrun: (not run|stopped)/.test(JSON.stringify(item.output)));
        // Each old call the log holds open is answered.
        const items = lines.map((line) => JSON.parse(line).payload);
        const open = items.filter((p) => p?.type === 'function_call' && p.arguments.includes('old-') && !items.some((end) => end?.type === 'function_call_output' && end.call_id === p.call_id));
        assert.equal(answered.length, open.length);
        if (short === 'child') assert.equal(open.length, 2);
      }
    });
  }
}

for (const heard of [true, false]) {
  test(`a main turn Codex completed, its end not in the log, beside an interrupted sub-agent${heard ? ' it interrupted by the log: a restart asks the model nothing' : ' the log does not say it knows of: a restart asks one request more, and none after another'}`, { skip, timeout: 60_000 }, async (t) => {
    // The call that runs as its sub-agent is interrupted ends by itself: the session's turn waits for that.
    let over;
    const ended = new Promise((resolve) => (over = resolve));
    const w = world(t, CLASSIC, async (who, k) => {
      if (who !== ROOT) return [lookupBy(CLASSIC, 'old-x')];
      if (k === 1) await until(() => w.ran.length > 0);
      if (k > 1) over('found');
      return [[spawn('child_a')], [agent('interrupt_agent', { target: '/root/child_a' })]][k] ?? [words('main done')];
    }, { call: () => ended });
    const a = await w.open_();
    await a.send('go');
    assert.equal((await a.turnEnd()).status, 'completed');
    await a.close();
    const child = `rollout:${w.children().get('child_a').id}`;
    const has = (lines, type) => lines.some((line) => line.includes(`"${type}"`));
    const { records } = await cutWhere(w, (lines) => has(lines, 'task_complete') && has(lines, 'turn_aborted'));
    // The sub-agent's end can come into the log after the turn's: the crash is then before both, so the turn's goes.
    const ends = new Set(records.flatMap(({ data }) => (data?.input?.streams?.transcript?.entries.some((one) => one.data.type === 'turn') ? [data.stepId] : [])));
    const left = structuredClone(records.filter(({ data }) => !ends.has(data?.stepId)));
    if (!heard) {
      const call = logOf(left).lines.map((line) => JSON.parse(line).payload).find((p) => p?.name === 'interrupt_agent').call_id;
      for (const { data } of left) for (const [stream, rollout] of Object.entries(data?.input?.streams ?? {})) {
        if (stream.startsWith('rollout:') && stream !== child) rollout.entries = rollout.entries.filter((one) => !interruptedIn([one.data]) && !one.data.includes(`"${call}"`));
      }
    }
    const b = world(t, CLASSIC, async () => [words('done')]);
    await (await b.store.open('s1')).append(left);
    const again = await b.open_();
    assert.equal(again.state, 'open_turn', 'the end is not in the log');
    await again.recover();
    assert.equal((await again.turnEnd()).status, 'completed');
    await again.close();
    const more = heard ? 0 : 1;
    assert.deepEqual([b.bodies.length, b.asked.length, b.booked.length], [more, more, more], 'each sent and booked once');
    const told = () => b.bodies.map(({ body }) => body.input.filter((item) => item.role === 'developer' && JSON.stringify(item).includes('not running now: /root/child_a.')).length);
    assert.deepEqual(told(), heard ? [] : [1]);
    const c = await b.open_();
    assert.equal(c.state, 'idle');
    await c.close();
    assert.equal(b.bodies.length, more, 'none after another restart');
    assert.deepEqual(b.ran, [], 'no call runs');
  });
}

// Codex ends an interrupted call itself, "cancelled", and the look has that in the log within a fraction of a second. On a
// slow machine it ends the turn first, and then writes no end for a call that had none yet: `cut` leaves that many of the two.
for (const replay of ['never', 'safe']) for (const cut of [2, 1, 0]) {
  test(`${replay}: a restart runs no call of an interrupted sub-agent that Codex has ended itself, and keeps Codex's one answer to it${cut < 2 ? `, ${cut} of the two in the log` : ''}`, { skip, timeout: 60_000 }, async (t) => {
    const w = world(t, CLASSIC, async (who, k) => {
      if (who !== ROOT) return [lookupBy(CLASSIC, 'old-x'), lookupBy(CLASSIC, 'old-y')];
      if (k === 0) return [spawn('child_a')];
      if (k === 1) return await until(async () => w.ran.length > 0 && JSON.stringify(await kept(w)).includes('old-y')), [agent('interrupt_agent', { target: '/root/child_a' })];
      return new Promise(() => {});
    }, { replay, call: (_args, { signal }) => new Promise((_, no) => signal.addEventListener('abort', () => no(signal.reason), { once: true })) });
    const answers = (items) => {
      const asked = items.flatMap((item) => (item?.type === 'function_call' && item.name === 'lookup' ? [item.call_id] : []));
      return asked.map((id) => items.filter((item) => item?.type === 'function_call_output' && item.call_id === id).map((item) => JSON.stringify(item.output)));
    };
    const stop = new AbortController();
    const a = await w.open_(stop.signal);
    await a.send('go');
    await until(async () => (await kept(w)).some((item) => item?.type === 'turn_aborted'));
    let { records, lines } = await cutWhere(w, (all) => {
      const each = answers(all.map((line) => JSON.parse(line).payload));
      return each.length === 2 && (each.every((one) => one.length === 1) || all.some((line) => line.includes('"turn_aborted"')));
    });
    stop.abort();
    await a.turnEnd().catch(() => undefined);
    await a.close();
    const ended = () => answers(lines.map((line) => JSON.parse(line).payload));
    t.diagnostic(`Codex ended ${ended().flat().length} of 2 calls`);
    if (ended().flat().length > cut) lines = logOf((records = withoutEnds(records, lines, cut ? 'old-y' : 'old-'))).lines;
    const before = ended();
    assert.ok(before.flat().length <= cut);
    assert.ok(before.flat().every((one) => one.includes('cancelled')), `Codex's own words: ${JSON.stringify(before)}`);

    const b = world(t, CLASSIC, async () => [words('done')], { replay });
    await (await b.store.open('s1')).append(records);
    const again = await b.open_();
    await again.recover();
    assert.equal((await again.turnEnd()).status, 'completed');
    await again.close();
    assert.deepEqual(b.ran, [], 'neither call runs');
    const after = answers(await kept(b));
    assert.deepEqual(after.map((one) => one.length), [1, 1], 'one answer each');
    assert.deepEqual(after.map((one, i) => (before[i].length ? one : [])), before, 'the one it had');
  });
}

test("a sub-agent's web search is kept as it ends, while an earlier one is still being written", { skip, timeout: 60_000 }, async (t) => {
  let release;
  const held = new Promise((resolve) => (release = resolve));
  const ownCalls = { opened: () => held, nestedIn: () => {}, ended: async () => {} };
  const search = (query) => ({ type: 'web_search_call', status: 'completed', action: { type: 'search', query } });
  const w = world(t, CLASSIC, async (who, k) => (who === ROOT ? (k === 0 ? [spawn('child_a')] : [words('main')]) : [search('first'), search('second'), words('found')]), { more: { webSearch: 'live' }, ownCalls });
  const a = await w.open_();
  await a.send('go');
  await until(async () => (await w.store.read('s1')).map((r) => JSON.stringify(r)).some((r) => r.includes('codex.web_search') && r.includes('second')), 10_000);
  release();
  assert.equal((await a.turnEnd()).status, 'completed');
  await a.close();
});

test("a sub-agent's own web search is a call of its own, on the live events and the host's record", { skip, timeout: 60_000 }, async (t) => {
  const rows = [];
  const ownCalls = { opened: async (...row) => void rows.push(row), nestedIn: () => {}, ended: async (id) => void rows.push([id, 'ended']) };
  const query = 'agentrun';
  const w = world(t, CLASSIC, async (who, k) => {
    if (who === ROOT) return k === 0 ? [spawn('child_a')] : [words('main')];
    return [{ type: 'web_search_call', status: 'completed', action: { type: 'search', query } }, words('found it')];
  }, { more: { webSearch: 'live' }, ownCalls });
  const a = await w.open_();
  await a.send('go');
  assert.equal((await a.turnEnd()).status, 'completed');
  const { id } = w.children().get('child_a');
  assert.deepEqual(w.events.filter((e) => e.conversation === id).map((e) => e.type), ['tool_start', 'tool_end', 'text', 'text_end']);
  assert.equal(w.events.find((e) => e.type === 'tool_start').name, 'web_search');
  assert.deepEqual(rows.map(([, name, , whose]) => [name, whose]), [['web_search', id], ['ended', undefined]]);
  assert.equal(rows[0][2].query, query);
  await a.close();
});

test("a sub-agent's script is a row of its own on the host's record, and one in the history it was started with is not", { skip, timeout: 60_000 }, async (t) => {
  const rows = [];
  const ownCalls = { opened: async (...row) => void rows.push(['opened', ...row]), nestedIn: (...row) => void rows.push(['nestedIn', ...row]), ended: async (...row) => void rows.push(['ended', ...row]) };
  const w = world(t, CODE, async (who, k) => {
    if (who === ROOT) return k === 0 ? [lookupBy(CODE, 'main')] : k === 1 ? [spawn('child_a', 'all')] : [words('main')];
    return k === 0 ? [lookupBy(CODE, 'child')] : k === 1 ? [{ type: 'custom_tool_call', name: 'exec', input: 'text("no call")' }] : [words('done')];
  }, { ownCalls });
  const a = await w.open_();
  await a.send('go');
  assert.equal((await a.turnEnd()).status, 'completed');
  const { id } = w.children().get('child_a');
  const opened = rows.filter(([what]) => what === 'opened');
  assert.deepEqual(opened.map(([, , name, input, whose]) => [name, /"main"|"child"|"no call"/.exec(input.script)[0], whose]), [['exec', '"main"', undefined], ['exec', '"child"', id], ['exec', '"no call"', id]]);
  const scripts = opened.map(([, exec]) => exec);
  assert.deepEqual(rows.filter(([what]) => what === 'nestedIn').map(([, , exec]) => exec), scripts.slice(0, 2));
  await until(() => rows.filter(([what]) => what === 'ended').length >= 3);
  assert.deepEqual(rows.filter(([what]) => what === 'ended').map(([, exec, , failed]) => [exec, failed]), scripts.map((exec) => [exec, false]));
  await a.close();
});

for (const deep of ['/root/child_a', '/root/child_a/child_b']) {
  test(`a script of ${deep} a crash cut ends failed on the host's record after the restart`, { skip, timeout: 60_000 }, async (t) => {
    const [opened, ended] = [[], []];
    const ownCalls = { opened: async (exec) => void opened.push(exec), nestedIn: () => {}, ended: async (exec, _output, failed) => void ended.push([exec, failed]) };
    let running;
    const reached = new Promise((resolve) => (running = resolve));
    const w = world(t, CODE, async (who, k) => {
      if (w.crashed) return [words('done')];
      if (who === deep) return [lookupBy(CODE, 'x')];
      return k === 0 ? [spawn(who === ROOT ? 'child_a' : 'child_b', 'all')] : [agent('wait_agent', { timeout_ms: 60_000 })];
    }, { ownCalls, call: (_args, { signal }) => (running(), new Promise((_, no) => signal.addEventListener('abort', () => no(signal.reason), { once: true }))) });
    const stop = new AbortController();
    const a = await w.open_(stop.signal);
    await a.send('go');
    await reached;
    w.crashed = true;
    stop.abort();
    await a.turnEnd().catch(() => undefined);
    await a.close();
    assert.deepEqual([opened.length, ended], [1, []]);
    const b = await w.open_();
    await b.recover();
    assert.equal((await b.turnEnd()).status, 'completed');
    await until(() => ended.length > 0, 5_000);
    assert.deepEqual(ended, [[opened[0], true]]);
    await b.close();
  });
}

test("a sub-agent started with a history that holds a script a restart answered fails nothing", { skip, timeout: 60_000 }, async (t) => {
  let running;
  const reached = new Promise((resolve) => (running = resolve));
  const w = world(t, CODE, async (who, k) => {
    if (who !== ROOT) return [words('child done')];
    return k === 0 ? [lookupBy(CODE, 'x')] : w.forked ? [words('main done')] : ((w.forked = true), [spawn('child_a', 'all')]);
  }, { call: async (_args, { signal }) => (running(), new Promise((_, no) => signal.addEventListener('abort', () => no(signal.reason), { once: true }))) });
  const stop = new AbortController();
  const a = await w.open_(stop.signal);
  await a.send('go');
  await reached;
  stop.abort();
  await a.turnEnd().catch(() => undefined);
  await a.close();
  const b = await w.open_();
  await b.recover();
  const end = await b.turnEnd();
  assert.equal(end.status, 'completed', JSON.stringify(end));
  assert.ok(outputs(w.bodies.find((one) => one.who !== ROOT).body).some((o) => o.includes('cut short')), 'its history holds the script');
  await b.close();
});

test('a sub-agent that keeps sending a broken call is refused after five, the main conversation goes on, and its next task has five tries again', { skip, timeout: 60_000 }, async (t) => {
  const w = world(t, CLASSIC, async (who, k) => {
    if (who !== ROOT) return [{ type: 'function_call', name: 'lookup', arguments: '{"q":"never' }];
    return [[spawn('child_a')], [agent('wait_agent', { timeout_ms: 20_000 })], [agent('followup_task', { target: 'child_a', message: 'go on' })], [agent('wait_agent', { timeout_ms: 20_000 })]][k] ?? [words('main done')];
  });
  const session = await w.open_();
  await session.send('go');
  const ended = await session.turnEnd();
  assert.equal(ended.status, 'completed', JSON.stringify(ended));
  const child = w.children().get('child_a').id;
  await new Promise((r) => setTimeout(r, 3_000));
  assert.equal(w.bodies.filter(({ who }) => who !== ROOT).length, 10, 'five for each task, and none after a refusal');
  assert.equal(w.asked.filter((id) => id === child).length, 10, 'and as many booked');
  assert.equal(w.asked.filter((id) => id === undefined).length, w.bodies.filter(({ who }) => who === ROOT).length, 'each of the main one\'s is sent and booked once');
  assert.deepEqual(w.ran, []);
  await session.close();
});

test('a main conversation that keeps sending a broken call ends its turn after five, a message waiting then is taken once, and the next one has five tries again', { skip, timeout: 60_000 }, async (t) => {
  const w = world(t, CLASSIC, async (_who, k) => {
    if (w.waiting && k === 9) await w.waiting();
    return [{ type: 'function_call', name: 'lookup', arguments: '{"q":"never' }];
  });
  const session = await w.open_();
  // A message that comes as Codex sends a request cuts it: Codex asks it again, the message added. Both are sent and booked.
  const said = ({ body }) => JSON.stringify(body).split('a waiting message').length - 1;
  const cuts = () => w.bodies.filter((one, i) => {
    const next = w.bodies[i + 1];
    const more = next?.body.input.slice(one.body.input.length);
    return more?.length === 1 && more[0].role === 'user' && said(one) === 0 && said(next) === 1
      && isDeepStrictEqual(next.body.input.slice(0, one.body.input.length), one.body.input);
  }).length;
  const failed = async (count, cut = 0) => {
    const end = await session.turnEnd();
    assert.equal(end.status, 'failed', JSON.stringify(end));
    assert.ok(end.error.includes(BROKEN_CALLS), end.error);
    await new Promise((r) => setTimeout(r, 1_000));
    const sent = cut === 1 && w.bodies.length === count + 1 && cuts() === 1 ? count + 1 : count;
    assert.deepEqual([w.bodies.length, w.asked.length, w.booked.length], [sent, sent, sent], 'five for each message, one more only for a request the message cut, each booked and settled once, and none after the refusal');
  };
  await session.send('go');
  await failed(5);
  w.waiting = () => session.steer('a waiting message', 'steer-1');
  await session.send('again');
  // On a slow machine Codex can use its last try before it has the waiting message; it then goes to the next turn.
  await session.turnEnd();
  const reached = w.bodies.some((one) => said(one) > 0);
  const tried = reached || w.bodies.length > 10 ? 15 : 10;
  await failed(tried, 1);
  let first = w.bodies.findIndex((one) => said(one) > 0);
  if (first < 0) {
    await session.send('once more');
    await failed(tried + 5);
    first = w.bodies.findIndex((one) => said(one) > 0);
  }
  assert.ok(first >= 0, 'the model has the waiting message');
  assert.ok(w.bodies.slice(first).every((one) => said(one) === 1), 'and has it once, in every request from there on');
  assert.deepEqual(w.ran, []);
  await session.close();
});

// A sub-agent was interrupted and given new work, and the log holds its earlier calls open.
/** One answer that asks for `a` and `b`. Of a script model's, one script: with two live, either call may be refused, and asked again. */
const lookupsBy = (model, a, b) => (model === CODE ? [{ type: 'custom_tool_call', name: 'exec', input: `text(await Promise.all([${[a, b].map((q) => `tools.lookup({ q: ${JSON.stringify(q)} })`)}]))` }] : [lookupBy(model, a), lookupBy(model, b)]);
/** `records` without the outputs of the calls that asked for `q`, a script's or the model's own. */
const withoutEnds = (records, lines, q, also = () => false) => {
  const payload = (line) => { try { return JSON.parse(line).payload; } catch { return undefined; } };
  const calls = new Set(lines.map(payload).filter((p) => /^(function|custom_tool)_call$/.test(p?.type) && String(p.arguments ?? p.input).includes(q)).map((p) => p.call_id));
  const isEnd = (p) => (/_call_output$/.test(p?.type) && calls.has(p.call_id)) || (p?.type === 'item_completed' && p.item?.type === 'DynamicToolCall' && String(p.item.arguments?.q).startsWith(q)) || also(p);
  const strip = (v) => (Array.isArray(v) ? v.filter((one) => !isEnd(payload(one?.data))).map(strip) : v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).map(([k, one]) => [k, strip(one)])) : v);
  const left = strip(records);
  assert.equal(calls.size, q === 'old-' && !lines.some((line) => line.includes('Promise.all')) ? 2 : 1);
  assert.ok(!journalRecords(foldSession('s1', left)).some(({ data }) => isEnd(payload(data))), 'no end of theirs is left');
  return left;
};
/** The arguments of the calls the scripts of `records` made. */
const scripted = (records) => journalRecords(records).flatMap(({ stream, data }) => (stream.startsWith('codex.nested:') ? [data.args.q] : []));
for (const [model, replay, held] of [[CLASSIC, 'never', false], [CLASSIC, 'safe', false], [CLASSIC, 'never', true], [CODE, 'never', false], [CODE, 'safe', false], [CODE, 'never', true]]) {
  test(`${model}, ${replay}: a restart goes on with a sub-agent's new work alone, not with a call${held ? ' that waited for an approval' : ''} of its interrupted turn`, { skip, timeout: 60_000 }, async (t) => {
    const inLog = (q) => async () => JSON.stringify(await kept(w)).includes(q);
    const stop = new AbortController();
    const w = world(t, model, async (who, k) => {
      if (who !== ROOT) return lookupsBy(model, ...(w.more ? ['new-x', 'new-y'] : ['old-x', 'old-y']));
      if (k === 0) return [spawn('child_a')];
      if (k === 1) return await until(() => (held ? w.gated : w.ran).length > 0), await until(inLog('old-y')), [agent('interrupt_agent', { target: '/root/child_a' })];
      if (k === 2) return (w.more = true), [agent('followup_task', { target: '/root/child_a', message: 'go on' })];
      return new Promise(() => {});
    }, { replay, gate: async (call) => (held ? new Promise((_, no) => (stop.signal.aborted ? no(stop.signal.reason) : stop.signal.addEventListener('abort', () => no(stop.signal.reason), { once: true }))) : 'allow'), call: (_args, { signal }) => new Promise((_, no) => signal.addEventListener('abort', () => no(signal.reason), { once: true })) });
    const a = await w.open_(stop.signal);
    await a.send('go');
    const newWork = (state, lines) => lines.some((line) => line.includes('new-y')) && (model === CLASSIC || scripted(state).some((q) => q.startsWith('new')));
    await until(async () => { const { state, lines } = logOf(await w.store.read('s1')); return newWork(state, lines); });
    const { records, lines } = await cutWhere(w, (all, state) => newWork(state, all));
    stop.abort();
    await a.turnEnd().catch(() => undefined);
    await a.close();

    const b = world(t, model, async () => [words('done')], { replay });
    await (await b.store.open('s1')).append(withoutEnds(records, lines, 'old-'));
    const again = await b.open_();
    await again.recover();
    assert.equal((await again.turnEnd()).status, 'completed');
    await again.close();
    assert.deepEqual([...b.ran, ...b.gated.map((call) => call.args.q)].filter((q) => q.startsWith('old')), [], 'none of the interrupted work runs or is asked about');
    const state = foldSession('s1', records);
    const begun = replay === 'never' ? [...state.effects.values()].map((e) => e.input?.q) : [];
    const waiting = (model === CLASSIC ? ['new-x', 'new-y'] : scripted(state).filter((q) => q.startsWith('new'))).filter((q) => !begun.includes(q));
    assert.ok(waiting.length > 0);
    assert.deepEqual(b.ran.toSorted(), waiting.toSorted(), 'the new work goes on, each call once');
    const ends = (await kept(b)).filter((item) => /_call_output$/.test(item?.type) && lines.some((line) => line.includes('old-') && line.includes(`"${item.call_id}"`)));
    assert.equal(ends.length, model === CODE ? 1 : 2, 'each old call is answered once');
    const said = ends.map((item) => item.output).join('\n');
    assert.equal(/may have (run|taken effect)|did not report a result/.test(said), w.ran.some((q) => q.startsWith('old')) || (held && model === CODE), said);
  });
}

// Codex writes each thread's file by itself: a crash can leave the end of the sub-agent's turn in the log and not yet the main
// thread's word that it interrupted it.
for (const model of [CLASSIC, CODE]) for (const replay of ['never', 'safe']) for (const parked of [undefined, 'before', 'after']) {
  test(`${model}, ${replay}: a restart runs no call${parked ? ` parked for an approval ${parked} the interrupt` : ''} of a sub-agent whose own log alone says it was interrupted`, { skip, timeout: 60_000 }, async (t) => {
    const stop = new AbortController();
    const untilStopped = (signal) => new Promise((_, no) => (signal.aborted ? no(signal.reason) : signal.addEventListener('abort', () => no(signal.reason), { once: true })));
    const aborted = async () => (await kept(w)).some((item) => item?.type === 'turn_aborted');
    const w = world(t, model, async (who, k) => {
      if (who !== ROOT) return lookupsBy(model, 'old-x', 'old-y');
      if (k === 0) return [spawn('child_a')];
      if (k === 1) return await until(async () => (parked ? w.gated : w.ran).length > 0 && JSON.stringify(await kept(w)).includes('old-y')), [agent('interrupt_agent', { target: '/root/child_a' })];
      return new Promise(() => {});
    }, { replay, gate: async () => (parked ? (parked === 'after' && (await until(aborted)), { park: true }) : 'allow'), call: (_args, { signal }) => untilStopped(signal) });
    const a = await w.open_(stop.signal);
    await a.send('go');
    await until(aborted);
    const { records, lines } = await cutWhere(w, (all) => all.some((line) => line.includes('"turn_aborted"')));
    stop.abort();
    await a.turnEnd().catch(() => undefined);
    await a.close();

    const b = world(t, model, async () => [words('done')], { replay });
    const left = withoutEnds(records, lines, 'old-', (p) => p?.type === 'item_completed' && p.item?.kind === 'interrupted');
    assert.ok(!interruptedIn(logOf(left).lines), "the main thread's word is not in the log");
    await (await b.store.open('s1')).append(left);
    const again = await b.open_();
    await again.recover();
    assert.equal((await again.turnEnd()).status, 'completed');
    await again.close();
    assert.deepEqual([b.ran, b.gated], [[], []], 'none of the interrupted work runs or is asked about');
    const ends = (await kept(b)).filter((item) => /_call_output$/.test(item?.type) && lines.some((line) => line.includes('old-') && line.includes(`"${item.call_id}"`)));
    assert.equal(ends.length, model === CODE ? 1 : 2, 'each call is answered once');
  });
}

for (const model of [CODE, CLASSIC]) {
  for (const when of ['resting', 'resting after the result', 'waiting in wait_agent']) {
    test(`${model}: reopened without sub-agents while ${when}, the main thread hears the call outcome once`, { skip, timeout: 60_000 }, async (t) => {
      const answered = when === 'resting after the result';
      const waiting = when === 'waiting in wait_agent';
      const w = world(t, model, async (who, k) => {
        if (who !== ROOT) return k === 0 ? [lookupBy(model, 'private argument')] : new Promise(() => {});
        if (k === 0) return [spawn('child_a')];
        return waiting ? [agent('wait_agent', { timeout_ms: 60_000 })] : [words('main rests')];
      }, { call: async (_, { signal }) => answered ? 'private result' : new Promise((_, no) => signal.addEventListener('abort', () => no(signal.reason), { once: true })) });
      const stop = new AbortController();
      const a = await w.open_(stop.signal);
      await a.send('go');
      await until(async () => {
        const lines = await kept(w);
        return w.ran.length && lines.some((p) => waiting ? p.name === 'wait_agent' : p.type === 'task_complete')
          && (!answered || lines.some((p) => /_call_output$/.test(p.type) && JSON.stringify(p.output).includes('private result')));
      });
      stop.abort();
      await a.turnEnd().catch(() => undefined);
      await a.close();

      const off = world(t, model, async () => [words('done')], { subagents: false });
      off.store = w.store;
      const b = await off.open_();
      await b.recover();
      assert.equal((await b.turnEnd()).status, 'completed');
      await b.close();
      assert.deepEqual(off.bodies.map(({ who }) => who), [ROOT]);
      const notices = (body) => body.input.filter((item) => item.role === 'developer' && JSON.stringify(item).includes('/root/child_a'));
      const { body } = off.bodies[0];
      const notes = notices(body);
      assert.equal(notes.length, 1);
      const text = notes[0].content[0].text;
      assert.match(text, /interrupted.*\/root\/child_a/);
      assert.match(text, /cannot be continued here/);
      assert.match(text, answered ? /lookup: completed/ : /lookup: interrupted.*may have taken effect/);
      assert.match(text, /Check the actual state before repeating/);
      assert.doesNotMatch(text, /private argument|private result|followup_task|spawn_agent/);
      const offered = [body.tools, ...body.input.filter((item) => item.type === 'additional_tools')];
      assert.doesNotMatch(JSON.stringify(offered), /spawn_agent|followup_task|wait_agent|collaboration|multi_agent_v1/);
      if (waiting) assert.match(outputs(body).join(), /Interrupted/);

      const c = await off.open_();
      await c.send('next');
      assert.equal((await c.turnEnd()).status, 'completed');
      await c.close();
      assert.equal(off.bodies.length, 2);
      assert.equal(notices(off.bodies[1].body).length, 1, 'only the original note remains');
      assert.deepEqual([...w.ran, ...off.ran], ['private argument']);
    });
  }

  const unsure = 'answered, but it may have been refused or have failed; its result is not here.';
  for (const [what, options, asks, says] of [
    ['was refused at the gate', { gate: async () => ({ deny: 'not allowed here' }) }, 1, unsure],
    ['failed with an error of its own', { call: async () => { throw new Error('private trouble'); } }, 1, 'failed.'],
    ['was made twice and finished', {}, 2, 'completed (2 calls).'],
  ]) {
    test(`${model}: reopened without sub-agents, a call that ${what} is told as that`, { skip, timeout: 60_000 }, async (t) => {
      const w = world(t, model, async (who, k) => {
        if (who === ROOT) return [k === 0 ? spawn('child_a') : words('main rests')];
        return k < asks ? [lookupBy(model, `private ${k}`)] : new Promise(() => {});
      }, options);
      const stop = new AbortController();
      const a = await w.open_(stop.signal);
      await a.send('go');
      // Every answer is in the log, the spawn's too, the sub-agent has read its own, and the main thread rests.
      await until(async () => {
        const lines = await kept(w);
        return w.bodies.filter(({ who }) => who !== ROOT).length === asks + 1 && lines.some((p) => p.type === 'task_complete')
          && lines.filter((p) => /_call_output$/.test(p.type)).length === asks + 1;
      });
      stop.abort();
      await a.turnEnd().catch(() => undefined);
      await a.close();
      assert.deepEqual([w.gated.length, w.ran.length], [asks, says === unsure ? 0 : asks]);

      const off = world(t, model, async () => [words('done')], { subagents: false });
      off.store = w.store;
      const b = await off.open_();
      await b.recover();
      assert.equal((await b.turnEnd()).status, 'completed');
      await b.close();
      const [note, ...more] = off.bodies[0].body.input.filter((item) => item.role === 'developer' && JSON.stringify(item).includes('/root/child_a'));
      assert.equal(more.length, 0);
      const { text } = note.content[0];
      assert.deepEqual(text.split('\n').filter((line) => line.startsWith('/root/child_a — ')), [`/root/child_a — lookup: ${says}`]);
      assert.doesNotMatch(text, /private|not allowed here/);
      assert.deepEqual(off.ran, []);
    });
  }

  test(`${model}: reopened without sub-agents, only a plain tool name is told`, { skip, timeout: 60_000 }, async (t) => {
    const names = ['no.such_tool-1', 'look up\nand then do more', 'x'.repeat(65)];
    const w = world(t, model, async (who, k) => {
      if (who === ROOT) return [k === 0 ? spawn('child_a') : words('main rests')];
      return k < names.length ? [{ type: 'function_call', name: names[k], arguments: '{}' }] : new Promise(() => {});
    });
    const stop = new AbortController();
    const a = await w.open_(stop.signal);
    await a.send('go');
    await until(async () => {
      const lines = await kept(w);
      return w.bodies.filter(({ who }) => who !== ROOT).length === names.length + 1 && lines.some((p) => p.type === 'task_complete')
        && lines.filter((p) => /_call_output$/.test(p.type)).length === names.length + 1;
    });
    stop.abort();
    await a.turnEnd().catch(() => undefined);
    await a.close();

    const off = world(t, model, async () => [words('done')], { subagents: false });
    off.store = w.store;
    const b = await off.open_();
    await b.recover();
    assert.equal((await b.turnEnd()).status, 'completed');
    await b.close();
    const note = off.bodies[0].body.input.find((item) => item.role === 'developer' && JSON.stringify(item).includes('/root/child_a'));
    const { text } = note.content[0];
    assert.deepEqual(text.split('\n').filter((line) => line.startsWith('/root/child_a — ')), [
      `/root/child_a — no.such_tool-1: ${unsure}`,
      `/root/child_a — a tool: ${unsure.slice(0, -1)} (2 calls).`,
    ]);
    assert.doesNotMatch(text, /do more|xxx/);
  });

  test(`${model}: reopened without sub-agents, a finished answer still unread is named`, { skip, timeout: 60_000 }, async (t) => {
    const w = world(t, model, async (who, k) => {
      if (who === ROOT) return k === 0 ? [spawn('child_a')] : new Promise(() => {});
      await until(() => w.bodies.filter((one) => one.who === ROOT).length === 2);
      return [words('child done')];
    });
    const stop = new AbortController();
    const a = await w.open_(stop.signal);
    await a.send('go');
    await until(async () => (await kept(w)).some((p) => p.type === 'task_complete'));
    stop.abort();
    await a.turnEnd().catch(() => undefined);
    await a.close();
    const off = world(t, model, async () => [words('done')], { subagents: false });
    off.store = w.store;
    const b = await off.open_();
    await b.recover();
    assert.equal((await b.turnEnd()).status, 'completed');
    await b.close();
    assert.deepEqual(off.bodies.map(({ who }) => who), [ROOT]);
    const note = off.bodies[0].body.input.find((item) => item.role === 'developer' && JSON.stringify(item).includes('/root/child_a'));
    assert.match(JSON.stringify(note), /finished, and their last answer did not reach you: \/root\/child_a/);
    assert.doesNotMatch(JSON.stringify(note), /followup_task|spawn_agent|child done/);
  });

  test(`${model}: reopened without sub-agents and with no earlier sub-agent, no extra request or note`, { skip, timeout: 60_000 }, async (t) => {
    const w = world(t, model, async () => [words('done')], { subagents: false });
    const a = await w.open_();
    await a.send('go');
    assert.equal((await a.turnEnd()).status, 'completed');
    await a.close();
    const { records } = await cutWhere(w, (lines) => lines.some((line) => line.includes('"task_complete"')));
    const off = world(t, model, async () => [words('done')], { subagents: false });
    await (await off.store.open('s1')).append(records);
    const b = await off.open_();
    await b.recover();
    assert.equal((await b.turnEnd()).status, 'completed');
    assert.equal(off.bodies.length, 0);
    await b.send('next');
    assert.equal((await b.turnEnd()).status, 'completed');
    assert.equal(off.bodies.length, 1);
    assert.doesNotMatch(JSON.stringify(off.bodies[0].body.input), /These sub-agents/);
    await b.close();
  });
}
