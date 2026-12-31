// What Codex writes to its rollout while a turn is under way is in the session's log well within a second, though Codex
// asks for nothing and its turn goes on. Each line is in the log once, whoever read it first. On the stand-in app-server: no
// key, no network, no Codex.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { FileTail } from '@parcha/agentrun-kernel/process';
import { Children } from '../dist/children.js';
import { memorySessionStore } from '@parcha/agentrun-kernel/testing';
import { codexAdapter } from '@parcha/agentrun-harness-codex';

process.env.AGENTRUN_CODEX_STANDIN = '1';
const FAKE = fileURLToPath(new URL('./fake-app-server.mjs', import.meta.url));
const ROOT = mkdtempSync(join(tmpdir(), 'agentrun-codex-soon-'));
after(() => rmSync(ROOT, { recursive: true, force: true }));

/** The rollout's lines in the session's log, in its order. */
const logged = async (store, key) =>
  (await store.read(key)).filter((r) => r.kind === 'kernel.start' && r.data?.name === 'journal')
    .flatMap((r) => Object.entries(r.data.input?.streams ?? {}).filter(([name]) => name.startsWith('rollout:')).flatMap(([, stream]) => stream.entries))
    .map((entry) => JSON.parse(entry.data));

test('a rollout line is in the log within half a second of its writing, in an open turn that asks for nothing, and once', { timeout: 60_000 }, async (t) => {
  const release = join(ROOT, 'release');
  const script = join(ROOT, 'script.json');
  writeFileSync(script, JSON.stringify(['busy lines']));
  const codex = codexAdapter({
    model: 'luna-test',
    provider: { origin: 'https://provider.invalid', credential: () => 'provider-secret' },
    sessionsDir: join(ROOT, 'sessions'),
    standIn: { command: process.execPath, args: [FAKE], env: { FAKE_CODEX_SCRIPT: script, FAKE_CODEX_RELEASE: release } },
  });
  const store = memorySessionStore();
  const s = await codex.open({ key: 's1', label: 'root', system: [], tools: [], context: 'fresh' }, {
    writer: await store.open('s1'), models: { beforeRequest: async () => {}, afterRequest: async () => {} }, signal: new AbortController().signal, onEvent: () => {},
  });
  t.after(() => s.close());
  await s.send('Go.');

  const late = new Map();
  for (const end = Date.now() + 3_500; Date.now() < end; await delay(10)) {
    for (const line of await logged(store, 's1')) if (line.payload.type === 'background_event' && !late.has(line.ordinal)) late.set(line.ordinal, Date.now() - Date.parse(line.timestamp));
  }
  writeFileSync(release, '');
  assert.equal((await s.turnEnd()).status, 'completed');
  assert.ok(late.size > 20, `lines came while the turn was open: ${late.size}`);
  const waits = [...late.values()].sort((a, b) => a - b);
  // The middle one, so a busy machine's one long pause is no failure: read every 2 s it is about a second.
  assert.ok(waits[Math.floor(waits.length / 2)] < 500, `ms from written to logged: ${waits.join(' ')}`);
  const ordinals = (await logged(store, 's1')).map((line) => line.ordinal);
  assert.deepEqual(ordinals, ordinals.map((_, at) => at), 'every line, in order, once');
});

test("a tool call that waits for its own line while the file is looked at takes no line twice: each call runs once, each line is in the log once", { timeout: 60_000 }, async (t) => {
  const script = join(ROOT, 'calls.json');
  const turns = 5;
  writeFileSync(script, JSON.stringify(Array.from({ length: turns }, (_, at) => `call charge {"amount":${at}}`)));
  const codex = codexAdapter({
    model: 'luna-test',
    provider: { origin: 'https://provider.invalid', credential: () => 'provider-secret' },
    sessionsDir: join(ROOT, 'calls'),
    // The call's line comes 500 ms after the call: its tool reads the file for it over and over, and the timer does beside it.
    standIn: { command: process.execPath, args: [FAKE], env: { FAKE_CODEX_SCRIPT: script, FAKE_CODEX_LAG_MS: '500' } },
  });
  const charged = [];
  const charge = { name: 'charge', description: 'Charge the card.', inputSchema: { type: 'object' }, replay: 'never', call: async (args) => { charged.push(args.amount); return { text: 'paid' }; } };
  const store = memorySessionStore();
  const s = await codex.open({ key: 's2', label: 'root', system: [], tools: [charge], context: 'fresh' }, {
    writer: await store.open('s2'), models: { beforeRequest: async () => {}, afterRequest: async () => {} }, signal: new AbortController().signal, onEvent: () => {},
  });
  t.after(() => s.close());
  for (let at = 0; at < turns; at++) {
    await s.send('Go.');
    assert.equal((await s.turnEnd()).status, 'completed');
  }
  assert.deepEqual(charged, [0, 1, 2, 3, 4], 'each call ran once');
  const lines = await logged(store, 's2');
  assert.deepEqual(lines.map((line) => line.ordinal), lines.map((_, at) => at), 'every line, in order, once');
  assert.equal(lines.filter((line) => line.payload.type === 'function_call').length, turns);
});

const message = (text) => JSON.stringify({ type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text }] } });
const receipt = (id) => JSON.stringify({ type: 'event_msg', payload: { type: 'item_completed', item: { type: 'UserMessage', client_id: id } } });

/** Keep the stand-in's turn notifications, but control the lines visible from its first user message on. */
async function readTurn(t, looks, close = false) {
  const read = FileTail.prototype.read;
  let started = false;
  t.mock.method(FileTail.prototype, 'read', function () {
    if (started) return looks.shift() ?? [];
    const lines = read.call(this);
    const at = lines.findIndex((line) => JSON.parse(line).payload?.role === 'user');
    if (at < 0) return lines;
    started = true;
    return lines.slice(0, at).concat(looks.shift());
  });
  const adapter = codexAdapter({
    model: 'luna-test',
    provider: { origin: 'https://provider.invalid', credential: () => 'k' },
    sessionsDir: mkdtempSync(join(ROOT, 'turn-')),
    standIn: { command: process.execPath, args: [FAKE] },
  });
  const store = memorySessionStore();
  const session = await adapter.open({ key: 'turn', label: 'root', system: [], tools: [], context: 'fresh' }, {
    writer: await store.open('turn'), models: { beforeRequest: async () => {}, afterRequest: async () => {} }, signal: new AbortController().signal, onEvent: () => {},
  });
  t.after(() => session.close());
  await session.send(close ? 'busy lines' : 'Go.');
  if (close) {
    for (let i = 0; i < 500 && !started; i++) await delay(20);
    assert.ok(started);
    await session.close();
  } else assert.equal((await session.turnEnd()).status, 'completed');
  const batches = (await store.read('turn')).filter((r) => r.kind === 'kernel.start' && r.data.name === 'journal').map((r) => r.data.input.streams);
  const end = batches.findIndex((batch) => batch.transcript?.entries.some(({ data }) => data.type === 'turn'));
  if (!close) assert.ok(end >= 0);
  return (close ? batches : batches.slice(0, end + 1)).map((batch) => Object.entries(batch).filter(([name]) => name.startsWith('rollout:')).flatMap(([, stream]) => stream.entries));
}

test('the turn ends with its last user message in the log even without a receipt or an end line', async (t) => {
  const batches = await readTurn(t, [[message('alone')]]);
  assert.equal(batches.flat().filter(({ data }) => data === message('alone')).length, 1);
});

test('closing an open turn keeps consecutive user messages without receipts once in order', async (t) => {
  const batches = await readTurn(t, [[message('one'), message('two')]], true);
  const users = batches.flat().map(({ data }) => data).filter((line) => JSON.parse(line).payload?.role === 'user');
  assert.deepEqual(users, [message('one'), message('two')]);
});

test('two messages split from their receipts are logged once in order, each with its own receipt', async (t) => {
  const batches = await readTurn(t, [[message('one')], [], [receipt('a'), message('two')], [receipt('b'), JSON.stringify({ type: 'event_msg', payload: { type: 'task_complete' } })]]);
  const pairs = batches.map((batch) => batch.filter(({ data }) => ['message', 'item_completed'].includes(JSON.parse(data).payload?.type))).filter((batch) => batch.length);
  assert.deepEqual(pairs.map((batch) => batch.map(({ data }) => data)), [[message('one'), receipt('a')], [message('two'), receipt('b')]]);
  assert.match(pairs[0][0].id, /:a$/);
  assert.match(pairs[1][0].id, /:b$/);
});

test('each worker waits for its own receipt and keeps a last message without one at its turn end', async () => {
  const kept = [];
  const children = new Children({ journal: { append: (stream, line) => kept.push([stream, line]), flush: async () => {} }, ctx: { live() {} }, changed() {} });
  const add = (threadId, looks) => {
    const child = {
      record: { threadId, agentPath: '/root/' + threadId }, lines: [], entry: { wrote() {} }, code: { note() {} },
      tail: { read: () => looks.shift() ?? [], sync: async () => {} },
    };
    children.known.set(threadId, child);
    children.all.set(threadId, Promise.resolve(child));
  };
  add('left', [[message('one')], [], [receipt('a'), message('two')], [receipt('b')]]);
  add('right', [[message('alone')]]);
  children.mirror();
  children.mirror();
  assert.deepEqual(kept, []);
  children.mirror();
  assert.deepEqual(kept, [['rollout:left', message('one')], ['rollout:left', receipt('a')]]);
  children.note('right', { method: 'turn/completed', params: { turn: { id: 'done', status: 'completed' } } });
  await children.settled();
  assert.deepEqual(kept.at(-1), ['rollout:right', message('alone')]);
  children.mirror();
  assert.deepEqual(kept.filter(([stream]) => stream === 'rollout:left').map(([, line]) => line), [message('one'), receipt('a'), message('two'), receipt('b')]);
});
