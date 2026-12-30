// A Codex thread started in place of one that held turns is given the conversation so far, once, as a note
// (harness.ts, process/context-note.ts), on the stand-in app-server, whose model requests carry the thread's history as
// Codex's do and whose threads keep the developer instructions they started with.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test as nodeTest } from 'node:test';
import { fileURLToPath } from 'node:url';
import { memorySessionStore } from '@parcha/agentrun-kernel/testing';
import { NOTE_BYTES, NOTE_HEAD } from '@parcha/agentrun-kernel/process';
import { codexAdapter } from '@parcha/agentrun-harness-codex';
import { CONVERSATION_CHANGED, CONVERSATION_RESTARTED } from '../dist/harness.js';

process.env.AGENTRUN_CODEX_STANDIN = '1';
const FAKE = fileURLToPath(new URL('./fake-app-server.mjs', import.meta.url));
const ROOT = mkdtempSync(join(tmpdir(), 'agentrun-codex-carried-'));
after(() => rmSync(ROOT, { recursive: true, force: true }));
const test = (name, fn) => nodeTest(name, { timeout: 60_000 }, fn);
const KEPT = 'Answer in tables from now on.';
const KEY = 'step:carried';
const times = (text, part) => text.split(part).length - 1;

/** One session on `store`, opened and closed a claim at a time. `answer`: what the model says to a request. */
function world(t, { store = memorySessionStore(), answer = () => 'ok', tools = [] } = {}) {
  const dir = mkdtempSync(join(ROOT, 't-'));
  const seen = [];
  const fetch = async (_url, init) => {
    const body = JSON.parse(init.body);
    seen.push(JSON.stringify(body.input));
    const events = await answer(body, seen.length);
    const list = typeof events === 'string' ? [{ type: 'response.output_text.delta', delta: events }] : events;
    return new Response(`${[...list, { type: 'response.completed', response: { usage: { input_tokens: 12, output_tokens: 3 } } }].map((e) => `data: ${JSON.stringify(e)}\n\n`).join('')}data: [DONE]\n\n`, { status: 200, headers: { 'content-type': 'text/event-stream' } });
  };
  const codex = codexAdapter({
    model: 'luna-test',
    provider: { origin: 'https://provider.invalid', credential: () => 'provider-secret' },
    price: () => 0,
    sessionsDir: join(dir, 'sessions'),
    standIn: { command: process.execPath, args: [FAKE], env: { FAKE_CODEX_MODEL: 'responses', FAKE_CODEX_INSTRUCTIONS: 'history' } },
    fetch,
  });
  /** A claim given `kept` (whether KEPT is still among its instructions). */
  const open = async (kept, signal = new AbortController().signal, conversation = undefined) => {
    const events = [];
    const session = await codex.open(
      { key: KEY, label: 'task', system: kept ? [`Be brief.\n\n${KEPT}`] : ['Be brief.'], tools, context: 'fresh', withdrawable: kept ? ['d1'] : [], ...(conversation ? { conversation } : {}) },
      { writer: await store.open(KEY), models: { beforeRequest: async () => {}, afterRequest: async () => {} }, signal, onEvent: (e) => events.push(e) }
    );
    return { session, notices: () => events.filter((e) => e.type === 'notice').map((e) => e.text) };
  };
  /** One claim that sends `text`: the requests it made, and what the run was told. */
  const turn = async (text, kept, conversation) => {
    const from = seen.length;
    const { session, notices } = await open(kept, undefined, conversation);
    try {
      await session.send(text);
      const end = await session.turnEnd();
      assert.equal(end.status, 'completed', JSON.stringify(end));
    } finally {
      await session.close();
    }
    return { asked: seen.slice(from), notices: notices() };
  };
  return { store, seen, open, turn };
}

test('an instruction withdrawn: the new thread is given the conversation so far once, never the withdrawn text, and a later turn on it is not given it again', async (t) => {
  const w = world(t);
  const first = await w.turn('The code word is heron.', true);
  assert.ok(first.asked.every((r) => r.includes(KEPT) && !r.includes(NOTE_HEAD)), 'setup: the first thread holds the text, and no note');
  const second = await w.turn('Which code word?', false);
  assert.deepEqual(second.notices, [CONVERSATION_RESTARTED]);
  const third = await w.turn('And once more?', false);
  assert.deepEqual(third.notices, []);
  for (const asked of [...second.asked, ...third.asked]) {
    assert.deepEqual([times(asked, NOTE_HEAD), times(asked, '- user: The code word is heron.'), times(asked, '- assistant: ok'), times(asked, KEPT)], [1, 1, 1, 0], asked.slice(0, 900));
    assert.ok(asked.indexOf(NOTE_HEAD) < asked.lastIndexOf('Which code word?'), 'the note comes before the message');
    assert.equal(JSON.parse(asked).find((item) => JSON.stringify(item).includes(NOTE_HEAD)).role, 'user', "never as the host's words");
  }
  assert.ok(third.asked[0].includes('And once more?') && times(third.asked[0], 'Which code word?') === 1, 'the third turn is on the second thread');
});

test('an agent changed since: a new thread is given the conversation so far once, and the turns after it stay on that thread', async (t) => {
  const w = world(t);
  await w.turn('The code word is heron.', true);
  const changed = await w.turn('Which code word?', true, 'msg_1');
  assert.deepEqual(changed.notices, [CONVERSATION_CHANGED]);
  const after = await w.turn('And once more?', true, 'msg_1');
  assert.deepEqual(after.notices, []);
  for (const asked of [...changed.asked, ...after.asked]) assert.deepEqual([times(asked, NOTE_HEAD), times(asked, '- user: The code word is heron.')], [1, 1], asked.slice(0, 900));
  assert.equal(times(after.asked[0], 'Which code word?'), 1);
  assert.deepEqual((await w.turn('Changed again.', true, 'msg_2')).notices, [CONVERSATION_CHANGED]);
});

test('nothing withdrawn: the thread is resumed, and no request holds a note', async (t) => {
  const w = world(t);
  await w.turn('The code word is heron.', true);
  const second = await w.turn('Which code word?', true);
  assert.ok(second.asked.every((r) => times(r, 'The code word is heron.') === 1 && !r.includes(NOTE_HEAD)));
  assert.deepEqual(second.notices, []);
});

/** `value` with each thread line that holds `part` in its place as a line that says nothing: the log's numbering stays. */
const without = (value, part) =>
  typeof value === 'string' && value.startsWith('{') && value.includes(part) ? '{"type":"other"}'
  : Array.isArray(value) ? value.map((item) => without(item, part))
  : value && typeof value === 'object' ? Object.fromEntries(Object.entries(value).map(([k, v]) => [k, without(v, part)]))
  : value;
/** A store that holds `records` as the session's log. */
async function holding(records) {
  const store = memorySessionStore();
  await (await store.open(KEY)).append(records);
  return store;
}

test("the earlier thread's log has no first line, so it can't be resumed: the new thread is given the conversation so far", async (t) => {
  const w = world(t);
  await w.turn('The code word is heron.', true);
  const cut = world(t, { store: await holding(without(await w.store.read(KEY), 'session_meta')) });
  const { asked } = await cut.turn('Which code word?', true);
  assert.ok(asked.every((r) => times(r, NOTE_HEAD) === 1 && r.includes('- user: The code word is heron.')), asked[0].slice(0, 900));
});

test('a crash after the new thread started and before the note was in its log: the resume gives it the note, once', async (t) => {
  const w = world(t);
  await w.turn('The code word is heron.', true);
  const before = (await w.store.read(KEY)).length;
  await w.turn('Which code word?', false);
  // The second claim's log up to the batch with its thread's first line, without the note.
  const all = await w.store.read(KEY);
  const meta = all.findIndex((r, i) => i >= before && JSON.stringify(r).includes('session_meta'));
  assert.ok(meta > 0 && all.slice(before, meta + 1).some((r) => JSON.stringify(r).includes('codex.thread')), 'setup: the second thread and its first line are in the log');
  const log = without(all.slice(0, meta + 1), NOTE_HEAD);
  assert.ok(JSON.stringify(log.slice(before)).includes('session_meta') && !JSON.stringify(log).includes(NOTE_HEAD), 'setup: the first line is there, the note is not');
  const cut = world(t, { store: await holding(log) });
  const { asked, notices } = await cut.turn('Which code word now?', false);
  assert.deepEqual(notices, [], 'the thread is resumed, not started again');
  assert.ok(asked.every((r) => times(r, NOTE_HEAD) === 1 && r.includes('- user: The code word is heron.') && !r.includes(KEPT)), asked[0].slice(0, 900));
});

test('a turn cut off before the new thread started: the note tells the turns before it, and the turn itself is told once, by the recovery', async (t) => {
  let asked;
  const reached = new Promise((resolve) => (asked = resolve));
  let go;
  const held = new Promise((resolve) => (go = resolve));
  const w = world(t, { answer: async (_body, n) => (n === 2 ? (asked(), await held, 'late') : 'ok') });
  await w.turn('The code word is heron.', true);
  // The log as a crash leaves it: the second turn's request is out, and has no answer.
  const { session } = await w.open(true);
  let log;
  try {
    await session.send('Count the open invoices.');
    await reached;
    log = structuredClone(await w.store.read(KEY));
    go();
    await session.turnEnd();
  } finally {
    go();
    await session.close();
  }
  const cut = world(t, { store: await holding(log) });
  const next = await cut.open(false);
  try {
    assert.equal(next.session.state, 'open_turn', 'setup: the turn is still owed');
    await next.session.recover();
    const end = await next.session.turnEnd();
    assert.equal(end.status, 'completed', JSON.stringify(end));
  } finally {
    await next.session.close();
  }
  assert.deepEqual(next.notices(), [CONVERSATION_RESTARTED]);
  const request = cut.seen[0];
  const note = JSON.parse(request).map((item) => item.content?.[0]?.text ?? '').find((text) => text.includes(NOTE_HEAD));
  assert.ok(note?.includes('- user: The code word is heron.') && !note.includes('Count the open invoices.'), String(note));
  assert.deepEqual([times(request, 'Count the open invoices.'), times(request, KEPT)], [1, 0], request.slice(0, 1500));
});

test('a turn a person stopped, then a new thread in its place: the new one is told of the stop and of the call that ran, never to carry on; the same thread is told nothing', async (t) => {
  for (const restarted of [true, false]) {
    let asked;
    const reached = new Promise((resolve) => (asked = resolve));
    const held = new Promise((resolve) => t.after(resolve));
    const call = [{ type: 'response.output_item.done', item: { type: 'function_call', name: 'count', call_id: 'call_count', arguments: '{}' } }];
    const count = { name: 'count', description: 'Counts.', inputSchema: { type: 'object', properties: {} }, replay: 'never', call: async () => ({ text: 'seven open invoices' }) };
    const w = world(t, { tools: [count], answer: async (_body, n) => (n === 1 ? call : n === 2 ? (asked(), await held, 'late') : 'ok') });
    const { session } = await w.open(true);
    try {
      await session.send('Count the open invoices.');
      await reached;
      await session.interrupt();
      assert.equal((await session.turnEnd()).status, 'interrupted');
      await session.stopCalls();
      assert.equal(session.state, 'open_turn', 'the turn waits for the next message');
    } finally {
      await session.close();
    }
    const next = await w.turn('What is the weather?', !restarted);
    assert.deepEqual(next.notices, restarted ? [CONVERSATION_RESTARTED] : []);
    const texts = JSON.parse(next.asked[0]).flatMap((item) => (item.content ?? []).map((part) => ({ role: item.role, text: part.text ?? '' })));
    const told = texts.filter(({ text }) => text.includes('[Stopped]'));
    assert.deepEqual(told.map(({ role }) => role), restarted ? ['developer'] : []);
    if (restarted) assert.match(told[0].text, /The user stopped your previous turn[^]*- count, call call_count: completed[^]*Do not go on with it unless they ask you to/);
    for (const { text } of texts) assert.ok(!text.includes('[Recovery]') && !text.includes('carry on with the task'), text);
    assert.ok(texts.at(-1).text.endsWith('What is the weather?'), texts.at(-1).text);
    assert.equal(times(next.asked[0], 'Count the open invoices.'), 1);
  }
});

test('a long conversation: the note keeps its first message and its newest within its bound', async (t) => {
  const w = world(t);
  const { session } = await w.open(true);
  try {
    for (let i = 0; i < 20; i += 1) {
      await session.send(`message ${i}. ${'語'.repeat(1_900)}`);
      assert.equal((await session.turnEnd()).status, 'completed');
    }
  } finally {
    await session.close();
  }
  const { asked } = await w.turn('Which was first?', false);
  const note = JSON.parse(asked[0]).map((item) => item.content?.[0]?.text ?? '').find((text) => text.includes(NOTE_HEAD));
  assert.ok(Buffer.byteLength(note) < NOTE_BYTES + 1_000 && Buffer.byteLength(note) > NOTE_BYTES * 0.8, `${Buffer.byteLength(note)} bytes`);
  assert.ok(note.includes('message 0.') && note.includes('message 19.') && !note.includes('message 5.'), 'the first and the newest');
});
