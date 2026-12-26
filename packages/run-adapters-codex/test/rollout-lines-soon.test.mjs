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
