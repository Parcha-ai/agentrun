// A message steered into a claude-agent session's turn in flight (AdapterSession.steer), on the scripted Agent SDK: the
// harness sends it to the CLI at priority `next`, the CLI hands it to the model at its next step (after the tool call in
// flight), in the same turn, and the session says when the model took it (message_taken). Placed again under the same id,
// it places nothing. Placed as the turn ends, it is never lost: it goes in that turn or starts the next.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test as nodeTest } from 'node:test';
import { foldSession, pendingSubmissions } from '@parcha/agentrun-kernel/kernel';
import { memorySessionStore } from '@parcha/agentrun-kernel/testing';
import { claudeAgentAdapter } from '@parcha/agentrun-harness-claude';
import { facts } from '@parcha/agentrun-harness-claude/facts';
import { fakeSdk } from '@parcha/agentrun-harness-claude/testing';

process.env.AGENTRUN_CLAUDE_AGENT_STANDIN = '1';
const test = (name, fn) => nodeTest(name, { timeout: 120_000 }, fn);
const ROOT = mkdtempSync(join(tmpdir(), 'agentrun-claude-steer-'));
after(() => rmSync(ROOT, { recursive: true, force: true }));
let n = 0;
const models = { beforeRequest: async () => {}, afterRequest: async () => {} };

/** A session on the scripted SDK whose input makes one `wait` call, held until `release()`; after the call the "model"
 *  says the last steer it was given, else "no steer". Anything else it is handed it echoes. */
async function session(t, key = 'step:steer', { around = (sdk) => sdk, onReply } = {}) {
  let release;
  let inside;
  const started = new Promise((resolve) => (inside = resolve));
  const released = new Promise((resolve) => (release = resolve));
  const wait = { name: 'wait', description: 'Wait.', inputSchema: { type: 'object' }, replay: 'safe', call: async () => { inside(); await released; return { text: 'waited' }; } };
  const seen = [];
  const sdk = fakeSdk({ mirrorLagMs: 10, script: (text) => (text.endsWith('go') ? 'call wait {}' : undefined), reply: ({ steers }) => (onReply?.(), steers.at(-1) ?? 'no steer'), onMessage: (m) => seen.push(m) });
  const adapter = claudeAgentAdapter({
    model: 'claude-test',
    provider: { origin: 'https://faux.invalid', credential: () => 'not-a-secret' },
    price: () => 0,
    sessionsDir: join(ROOT, `s${n++}`),
    standIn: { command: process.execPath },
    sdk: around(sdk),
  });
  const store = memorySessionStore();
  const events = [];
  const s = await adapter.open({ key, label: 'steer', system: [], tools: [wait], context: 'fresh' }, { store, writer: await store.open(key), models, signal: new AbortController().signal, onEvent: (e) => events.push(e) });
  t.after(() => s.close());
  return { s, store, key, events, seen, started, release };
}

/** The turn's end, or 'still open' where it does not come. */
const endOf = (s) => Promise.race([s.turnEnd(), new Promise((resolve) => setTimeout(resolve, 10_000, { status: 'still open' }).unref())]);
const said = (events) => events.filter((e) => e.type === 'text').map((e) => e.delta).join('');

test('claude-agent declares that it steers: a message sent while it works lands mid-turn', () => {
  assert.equal(facts.steer, true);
});

test('a steer placed while a tool call runs reaches the model at its next step, after the call ends, in the same turn, and the session says when the model took it', async (t) => {
  const { s, store, key, events, seen, started, release } = await session(t);
  await s.send('go');
  await started;
  await s.steer('check the totals', 'req-1');
  // The call is still running: the model has not been given the steer yet.
  assert.equal(events.some((e) => e.type === 'message_taken' && e.ids.includes('req-1')), false, 'not taken while the call runs');
  release();
  assert.equal((await s.turnEnd()).status, 'completed');

  const steer = seen.find((m) => m.text === 'check the totals');
  assert.equal(steer?.priority, 'next', `the CLI was handed it at priority next: ${JSON.stringify(seen)}`);
  const callEnd = events.findIndex((e) => e.type === 'tool_end' && e.name === 'wait');
  const taken = events.findIndex((e) => e.type === 'message_taken' && e.ids.includes('req-1'));
  assert.ok(callEnd >= 0 && taken > callEnd, `taken after the call it was sent during ended: ${JSON.stringify(events.map((e) => e.type))}`);
  assert.match(said(events), /check the totals$/, 'the next step answered it');
  assert.equal(events.filter((e) => e.type === 'turn_end').length, 1, 'one turn: the steer went into the turn in flight');
  const folded = foldSession(key, await store.read(key));
  assert.deepEqual(folded.submissions.filter((x) => x.id === 'req-1').map((x) => x.kind), ['steer'], 'one submission, a steer');
  assert.deepEqual(pendingSubmissions(folded), [], 'nothing left pending');
});

test('a turn that takes more messages than its result names (64) ends, with each of them read, and the next message has its answer', async (t) => {
  const { s, events, seen, started, release } = await session(t);
  await s.send('go');
  await started;
  const texts = Array.from({ length: 70 }, (_, i) => `news ${i}`);
  await Promise.all(texts.map((text, i) => s.steer(text, `news-${i}`)));
  release();
  assert.equal((await endOf(s)).status, 'completed', 'the turn ends');
  assert.deepEqual(texts.filter((text) => seen.filter((m) => m.text === text).length !== 1), [], 'the model was handed each once');
  assert.deepEqual(texts.filter((_, i) => !events.some((e) => e.type === 'message_taken' && e.ids.includes(`news-${i}`))), [], 'and the session says so of each');
  await s.send('what is next');
  assert.equal((await s.turnEnd()).status, 'completed');
  assert.match(said(events), /echo: what is next$/);
});

for (const [what, count, early] of [
  ['a turn that takes more messages than its result names (64), and one more sent as its answer is written', 70, false],
  ["one more sent as a turn's answer is written, which the CLI says it took before that turn's result, and the result does not name", 1, true],
]) test(`${what}: the turn goes on until that one has its answer, once`, async (t) => {
  let sendLate;
  const sent = new Map();
  let first = true;
  // The turn's result waits until the CLI was sent the late message.
  const around = (sdk) => ({ ...sdk, query: ({ prompt, options }) => {
    const q = sdk.query({ options, prompt: (async function* () { for await (const m of prompt) { sent.set(m.message.content, m.uuid); yield m; } })() });
    const read = async function* () {
      for await (const m of q) {
        if (m.type === 'result' && first) {
          first = false;
          for (const end = Date.now() + 20_000; !sent.has('one more'); await new Promise((resolve) => setTimeout(resolve, 5))) assert.ok(Date.now() < end, 'the late message was sent');
          if (early) yield { type: 'command_lifecycle', command_uuid: sent.get('one more'), state: 'started' };
        }
        yield m;
      }
    };
    return new Proxy(q, { get: (target, name) => (name === Symbol.asyncIterator ? read : typeof target[name] === 'function' ? target[name].bind(target) : target[name]) });
  } });
  const { s, events, seen, started, release } = await session(t, `step:late-${count}`, { around, onReply: () => sendLate?.() });
  await s.send('go');
  await started;
  await Promise.all(Array.from({ length: count }, (_, i) => s.steer(`news ${i}`, `news-${i}`)));
  sendLate = () => { sendLate = undefined; void s.steer('one more', 'late'); };
  release();
  assert.equal((await endOf(s)).status, 'completed');
  assert.match(said(events), /echo: one more$/, 'its answer is there as the turn ends');
  assert.equal(seen.filter((m) => m.text === 'one more').length, 1, 'the model was handed it once');
  assert.equal(events.filter((e) => e.type === 'turn_end').length, 1, 'and the session said one end');
});

test('a steer placed again under the same id (a runner lost after placing it hands the row on again) places nothing and starts no turn, and the session says the model has it', async (t) => {
  const { s, store, key, events, seen, started, release } = await session(t);
  await s.send('go');
  await started;
  await s.steer('check the totals', 'req-1');
  release();
  await s.turnEnd();
  // The CLI's transcript lines reach the session's log once their coalesce window has passed.
  await new Promise((resolve) => setTimeout(resolve, 400));
  const takenBefore = events.filter((e) => e.type === 'message_taken' && e.ids.includes('req-1')).length;

  await s.steer('check the totals', 'req-1');
  assert.equal((await s.turnEnd()).status, 'completed');
  assert.equal(events.filter((e) => e.type === 'turn_end').length, 1, 'no second turn');
  assert.equal(seen.filter((m) => m.text === 'check the totals').length, 1, 'the CLI was handed it once');
  const folded = foldSession(key, await store.read(key));
  assert.equal(folded.submissions.filter((x) => x.id === 'req-1').length, 1, 'one submission under the id');
  assert.equal(events.filter((e) => e.type === 'message_taken' && e.ids.includes('req-1')).length, takenBefore + 1, 'said again: the model has it');
});

test('a steer placed with no turn in flight starts a turn of its own, which the session tracks to its end', async (t) => {
  const { s, events, seen, started, release } = await session(t);
  await s.send('go');
  await started;
  release();
  await s.turnEnd();
  await s.steer('and the dates', 'req-2');
  assert.equal((await s.turnEnd()).status, 'completed');
  assert.equal(seen.filter((m) => m.text.endsWith('and the dates')).length, 1, `the CLI was handed it once: ${JSON.stringify(seen)}`);
  assert.equal(events.filter((e) => e.type === 'turn_end').length, 2);
  assert.ok(events.some((e) => e.type === 'message_taken' && e.ids.includes('req-2')));
  assert.match(said(events), /echo: [^]*and the dates$/, 'the model answered it');
});

/** What the run's loop does with a message a stop left unread: placed again, then, if the session does not say the model
 *  has it, the turn left open is recovered (turn-messages.ts cliSteerAnswered). */
async function again(s, events, id) {
  await s.steer(`words of ${id}`, id);
  if (!events.some((e) => e.type === 'message_taken' && e.ids.includes(id)) && s.state === 'open_turn') await s.recover();
}

test('a message sent as a stop comes, at every point of its placing: the model is handed it once', async (t) => {
  for (const delay of [0, 1, 2, 4, 8, 16, 32, 64]) {
    const { s, store, key, events, seen, started, release } = await session(t, `step:stop-race-${delay}`);
    await s.send('go');
    await started;
    const placing = s.steer('words of req-1', 'req-1').catch((error) => error);
    if (delay) await new Promise((resolve) => setTimeout(resolve, delay));
    const stopped = s.interrupt();
    release();
    await Promise.all([stopped, placing]);
    await again(s, events, 'req-1');
    await s.turnEnd();
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.deepEqual(pendingSubmissions(foldSession(key, await store.read(key))), [], `after ${delay} ms: nothing left pending`);
    assert.equal(seen.map((m) => m.text).join('\n').split('words of req-1').length - 1, 1, `after ${delay} ms: ${JSON.stringify(seen)}`);
    assert.ok(events.some((e) => e.type === 'message_taken' && e.ids.includes('req-1')), `after ${delay} ms: the session said the model took it`);
    await s.close();
  }
});

test('two messages at once right after a stop, one of them the message the stop left unread or neither: the model is handed each once', async (t) => {
  for (const [name, ids] of [['unread first', ['req-1', 'req-2']], ['unread second', ['req-2', 'req-1']], ['two new', ['req-2', 'req-3']]]) {
    const { s, store, key, events, seen, started, release } = await session(t, `step:at-once-${ids.join('-')}`);
    await s.send('go');
    await started;
    await s.steer('words of req-1', 'req-1');
    const stopped = s.interrupt();
    release();
    await stopped;
    assert.equal(s.state, 'open_turn', name);
    await Promise.all(ids.map((id) => (id === 'req-1' ? again(s, events, id) : s.steer(`words of ${id}`, id))));
    // Neither starts anything in a turn a stop ended: its host takes it up.
    if (s.state === 'open_turn') await s.recover();
    for (let end = await s.turnEnd(); ; ) {
      assert.equal(end.status, 'completed', name);
      const next = await s.turnEnd();
      if (next === end) break;
      end = next;
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.deepEqual(pendingSubmissions(foldSession(key, await store.read(key))), [], `${name}: nothing left pending`);
    const handed = seen.map((m) => m.text).join('\n');
    for (const id of new Set(['req-1', ...ids])) {
      assert.equal(handed.split(`words of ${id}`).length - 1, 1, `${name}: ${id} handed to the CLI once: ${JSON.stringify(seen)}`);
      assert.ok(events.some((e) => e.type === 'message_taken' && e.ids.includes(id)), `${name}: the session said the model took ${id}`);
    }
    await s.close();
  }
});

test('a second stop while the message the first left unread is being placed again: nothing runs, and the next message brings it along, once', async (t) => {
  const { s, events, seen, started, release } = await session(t, 'step:two-stops');
  await s.send('go');
  await started;
  await s.steer('words of req-1', 'req-1');
  const stopped = s.interrupt();
  release();
  await stopped;
  const handed = seen.length;
  const recovering = s.recover();
  await s.interrupt();
  await recovering;
  assert.equal((await s.turnEnd()).status, 'interrupted', 'the second stop stopped it');
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.deepEqual([s.state, seen.length], ['open_turn', handed], 'the CLI was handed nothing');
  await s.send('and now this');
  assert.equal((await s.turnEnd()).status, 'completed');
  assert.equal(seen.map((m) => m.text).join('\n').split('words of req-1').length - 1, 1, JSON.stringify(seen));
  assert.ok(events.some((e) => e.type === 'message_taken' && e.ids.includes('req-1')));
});

test("the runner's own text sent as a stop comes starts no turn after it: the next message brings it along, once", async (t) => {
  const note = 'agentrun:background-ended:1';
  for (const delay of [0, 1, 2, 4, 8, 16]) {
    const { s, events, seen, started, release } = await session(t, `step:own-text-${delay}`);
    await s.send('go');
    await started;
    const placing = s.steer('the suite ended', note).catch((error) => error);
    if (delay) await new Promise((resolve) => setTimeout(resolve, delay));
    const stopped = s.interrupt();
    release();
    await Promise.all([stopped, placing]);
    const handed = seen.length;
    await s.steer('the suite ended', note);
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.deepEqual([s.state, seen.length, events.filter((e) => e.type === 'turn_end').length], ['open_turn', handed, 1], `after ${delay} ms: the stopped turn stays stopped`);
    await s.send('and now this');
    assert.equal((await s.turnEnd()).status, 'completed');
    assert.equal(seen.slice(handed).map((m) => m.text).join('\n').split('the suite ended').length - 1, 1, `after ${delay} ms: ${JSON.stringify(seen)}`);
    await s.close();
  }
});

test("a person's unread message and the runner's own text, sent as a stop comes: one turn after it, with each once", async (t) => {
  const note = 'agentrun:background-ended:1';
  for (const delay of [0, 1, 2, 4, 8, 16]) {
    const { s, events, seen, started, release } = await session(t, `step:both-${delay}`);
    await s.send('go');
    await started;
    await s.steer('words of req-1', 'req-1');
    const placing = s.steer('the suite ended', note).catch((error) => error);
    if (delay) await new Promise((resolve) => setTimeout(resolve, delay));
    const stopped = s.interrupt();
    release();
    await Promise.all([stopped, placing]);
    await again(s, events, 'req-1');
    assert.equal((await s.turnEnd()).status, 'completed', `after ${delay} ms`);
    const handed = seen.map((m) => m.text).join('\n');
    assert.deepEqual(['words of req-1', 'the suite ended'].map((words) => handed.split(words).length - 1), [1, 1], `after ${delay} ms: ${JSON.stringify(seen)}`);
    await s.close();
  }
});

test('a steer placed as the turn ends, at every point of its ending: the model is handed it once, and the turn the session reports then covers it', async (t) => {
  // From the call's end through the turn's last write: the steer lands mid-turn, as the drive's inbox closes, or after.
  for (const delay of [0, 1, 2, 4, 8, 12, 16, 24, 32, 48, 64, 96, 128, 200]) {
    const { s, store, key, events, seen, started, release } = await session(t, `step:race-${delay}`);
    await s.send('go');
    await started;
    release();
    await new Promise((resolve) => setTimeout(resolve, delay));
    await s.steer('check the totals', `req-${delay}`);
    // The turn in flight when the steer was placed, or the one it started: either way it ends having handed it on.
    for (let end = await s.turnEnd(); ; ) {
      assert.equal(end.status, 'completed', `delay ${delay}`);
      const next = await s.turnEnd();
      if (next === end) break;
      end = next;
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
    const folded = foldSession(key, await store.read(key));
    assert.deepEqual(pendingSubmissions(folded), [], `delay ${delay}: nothing left pending`);
    const handed = seen.filter((m) => m.text.endsWith('check the totals'));
    assert.equal(handed.length, 1, `delay ${delay}: the CLI was handed it once: ${JSON.stringify(seen)}`);
    assert.ok(events.some((e) => e.type === 'message_taken' && e.ids.includes(`req-${delay}`)), `delay ${delay}: the session said the model took it`);
    assert.match(said(events), /check the totals$/, `delay ${delay}: the model answered it`);
    await s.close();
  }
});

test('a session opened after the steer\'s turn ended (a runner lost before it recorded the steer): the steer placed again starts no turn, the session says the model has it, and turnEnd() gives the turn that answered it', async (t) => {
  const first = await session(t, 'step:steer-reopen');
  await first.s.send('go');
  await first.started;
  await first.s.steer('check the totals', 'req-1');
  first.release();
  assert.equal((await first.s.turnEnd()).status, 'completed');
  // The CLI's transcript lines reach the session's log once their coalesce window has passed.
  await new Promise((resolve) => setTimeout(resolve, 400));
  await first.s.close();

  // The next runner's session, over the same records.
  const sdk = fakeSdk({ mirrorLagMs: 10, script: () => undefined, onMessage: (m) => first.seen.push(m) });
  const adapter = claudeAgentAdapter({ model: 'claude-test', provider: { origin: 'https://faux.invalid', credential: () => 'not-a-secret' }, price: () => 0, sessionsDir: join(ROOT, `s${n++}`), standIn: { command: process.execPath }, sdk });
  const events = [];
  const s = await adapter.open({ key: first.key, label: 'steer', system: [], tools: [], context: 'fresh' }, { store: first.store, writer: await first.store.open(first.key), models, signal: new AbortController().signal, onEvent: (e) => events.push(e) });
  t.after(() => s.close());
  assert.equal(s.state, 'idle', 'the turn ended before this session opened');
  await s.steer('check the totals', 'req-1');
  assert.ok(events.some((e) => e.type === 'message_taken' && e.ids.includes('req-1')), 'the session says the model has it');
  assert.equal((await s.turnEnd()).status, 'completed', 'the turn that answered it');
  assert.equal(events.filter((e) => e.type === 'turn_end').length, 0, 'no turn started');
  assert.equal(first.seen.filter((m) => m.text === 'check the totals').length, 1, 'the CLI was handed it once');
});

// The CLI hands the messages that wait together for a turn to the model as one user message, under the last one's id.
for (const [what, texts, inTurn] of [
  ['two messages sent quickly at a turn\'s start', ['one', 'two'], false],
  ['three messages that wait for the turn in flight, which has no step left to take them', ['one', 'two', 'three'], true],
]) {
  test(`${what}: the session says the model took each, in order, and each placed again by the next runner starts nothing`, async (t) => {
    const key = `step:joined-${texts.length}`;
    const store = memorySessionStore();
    const seen = [];
    const answering = Promise.withResolvers();
    const letGo = Promise.withResolvers();
    const quick = { name: 'quick', description: 'Quick.', inputSchema: { type: 'object' }, replay: 'safe', call: async () => ({ text: 'done' }) };
    const open = async () => {
      // `go` makes its one call, then says its answer in pieces: held at the first, with no step to come.
      let naps = 0;
      const sdk = fakeSdk({
        mirrorLagMs: 10,
        script: (text) => (text.endsWith('go') ? 'batch {"n":1,"gapMs":0,"tool":"quick","args":{},"then":{"n":2,"gapMs":0}}' : undefined),
        sleep: async () => { if (++naps === 2) { answering.resolve(); await letGo.promise; } },
        onMessage: (m) => seen.push(m.text),
      });
      const adapter = claudeAgentAdapter({ model: 'claude-test', provider: { origin: 'https://faux.invalid', credential: () => 'not-a-secret' }, price: () => 0, sessionsDir: join(ROOT, `s${n++}`), standIn: { command: process.execPath }, sdk });
      const events = [];
      const s = await adapter.open({ key, label: 'joined', system: [], tools: [quick], context: 'fresh' }, { store, writer: await store.open(key), models, signal: new AbortController().signal, onEvent: (e) => events.push(e) });
      t.after(() => s.close());
      return { s, taken: () => events.filter((e) => e.type === 'message_taken').flatMap((e) => e.ids).filter((id) => texts.includes(id)), turns: () => events.filter((e) => e.type === 'turn_end').length };
    };
    const first = await open();
    if (inTurn) {
      await first.s.send('go');
      await answering.promise;
    }
    const placed = texts.map((text) => first.s.steer(text, text));
    await Promise.all(placed);
    letGo.resolve();
    for (let end = await first.s.turnEnd(); ; ) {
      assert.equal(end.status, 'completed');
      const next = await first.s.turnEnd();
      if (next === end) break;
      end = next;
    }
    await new Promise((resolve) => setTimeout(resolve, 400));
    assert.deepEqual(first.taken(), texts);
    if (inTurn) {
      assert.ok(JSON.stringify(await store.read(key)).includes(JSON.stringify(texts.join('\n'))), 'they went to the model as one');
    }
    await first.s.close();

    const next = await open();
    for (const text of texts) await next.s.steer(text, text);
    assert.deepEqual(next.taken(), texts, 'the next runner is told the model has each');
    assert.equal(next.turns(), 0);
    assert.deepEqual(seen.filter((text) => texts.includes(text)), texts, 'the CLI was handed each once');
  });
}

test("two waiting messages: both are answered, and the model is handed each once", async (t) => {
  const PERSON = [['one', 'req-1'], ['two go', 'req-2']];
  const HOST = PERSON.map(([text, id]) => [text, id, { origin: { kind: 'server', reason: 'background_ended' } }]);
  for (const [name, messages] of [['a person', PERSON], ['the host', HOST], ['a person, then the host', [PERSON[0], HOST[1]]], ['the host, then a person', [HOST[0], PERSON[1]]]]) {
    let atEnd;
    let inside;
    let release;
    const called = new Promise((resolve) => (inside = resolve));
    const released = new Promise((resolve) => (release = resolve));
    const wait = { name: 'wait', description: 'Wait.', inputSchema: { type: 'object' }, replay: 'safe', call: async () => { inside(); await released; return { text: 'waited' }; } };
    const seen = [];
    // The second message's turn makes the call, held until `release()`.
    const sdk = fakeSdk({ mirrorLagMs: 10, script: (text) => (text.endsWith('go') ? 'call wait {}' : undefined), reply: () => 'done', onMessage: (m) => seen.push(m.text) });
    const adapter = claudeAgentAdapter({ model: 'claude-test', provider: { origin: 'https://faux.invalid', credential: () => 'not-a-secret' }, price: () => 0, sessionsDir: join(ROOT, `s${n++}`), standIn: { command: process.execPath }, sdk });
    const store = memorySessionStore();
    const taken = [];
    const writer = await store.open('k');
    const gated = { ...writer, append: async (records, ...rest) => {
      const now = atEnd;
      if (now && JSON.stringify(records).includes('"type":"turn"')) {
        atEnd = undefined;
        now();
      }
      return writer.append(records, ...rest);
    } };
    const s = await adapter.open({ key: 'k', label: 'k', system: [], tools: [wait], context: 'fresh' }, { store, writer: gated, models, signal: new AbortController().signal, onEvent: (e) => { if (e.type === 'message_taken') taken.push(...e.ids); } });
    t.after(() => s.close());
    const placing = [];
    atEnd = () => { for (const [text, id, how] of messages) placing.push(s.steer(text, id, 'steer', how)); };
    await s.send('start');
    // The run's loop: each message's turn waited on, the last once its answer is under way.
    let over = false;
    const run = (async () => {
      let end = await s.turnEnd();
      await Promise.all(placing);
      for (const [text, id, how] of messages) {
        if (text === 'two go') await called;
        if (!taken.includes(id)) await s.steer(text, id, 'steer', how);
        end = await s.turnEnd();
      }
      over = true;
      return end;
    })();
    await called;
    await new Promise((resolve) => setTimeout(resolve, 200));
    assert.equal(placing.length, 2, name);
    assert.equal(over, false, `${name}: the second's answer is waited for`);
    release();
    assert.equal((await run).status, 'completed', name);
    assert.deepEqual([...new Set(taken)].filter((id) => id.startsWith('req-')), ['req-1', 'req-2'], name);
    assert.deepEqual(messages.map(([text]) => seen.join('\n').split(text).length - 1), [1, 1], `${name}: each handed once: ${JSON.stringify(seen)}`);
    assert.deepEqual(pendingSubmissions(foldSession('k', await store.read('k'))), [], name);
    await s.close();
  }
});
