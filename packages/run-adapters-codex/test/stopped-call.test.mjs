// A stop (a person's, or an attached client's Esc) that lands after Codex wrote a host call's line and before it asked the
// host to run it: the call is the person's to have stopped. The next message's drive resumes the thread with that call
// answered as not run, and never runs it, on the stand-in app-server (fake-app-server.mjs `idle called`).
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { memorySessionStore } from '@parcha/agentrun-kernel/testing';
import { codexAdapter } from '@parcha/agentrun-harness-codex';
import { STOPPED_CALL } from '../dist/harness.js';
import { STAND_IN } from './stand-in.mjs';

process.env.AGENTRUN_CODEX_STANDIN = '1';
const ROOT = mkdtempSync(join(tmpdir(), 'agentrun-codex-stopped-call-'));
after(() => rmSync(ROOT, { recursive: true, force: true }));

test("a host call whose line Codex wrote before a stop, never asked of the host, is never run on the next message: Codex is told it was not run", { timeout: 60_000 }, async (t) => {
  const script = join(ROOT, 'script.json');
  writeFileSync(script, JSON.stringify(['idle called lookup', 'after the stop']));
  const adapter = codexAdapter({
    model: 'luna-test',
    provider: { origin: 'https://provider.invalid', credential: () => 'provider-secret' },
    price: () => 0,
    sessionsDir: join(ROOT, 'sessions'),
    standIn: { command: process.execPath, args: [STAND_IN], env: { FAKE_CODEX_SCRIPT: script } },
  });
  const ran = [];
  const lookup = { name: 'lookup', description: 'Look a thing up.', inputSchema: { type: 'object', properties: {} }, replay: 'never', call: async (args) => (ran.push(args), { text: 'found' }) };
  const store = memorySessionStore();
  const texts = [];
  const io = { writer: await store.open('s1'), models: { beforeRequest: async () => ({ turn: 0 }), afterRequest: async () => {} }, signal: new AbortController().signal, onEvent: (event) => event.type === 'text' && texts.push(event.delta), gate: async () => 'allow' };
  const session = await adapter.open({ key: 's1', label: 'root', system: [], tools: [lookup], context: 'fresh' }, io);
  t.after(() => session.close());
  await session.send('go');
  // The stand-in's word, then the call's line: written before the stop.
  for (let i = 0; i < 100 && !texts.join('').includes('Working on it.'); i++) await new Promise((r) => setTimeout(r, 20));
  await new Promise((r) => setTimeout(r, 300));
  await session.interrupt();
  assert.equal((await session.turnEnd()).status, 'interrupted');
  await session.send('after the stop');
  assert.equal((await session.turnEnd()).status, 'completed');
  assert.deepEqual(ran, [], 'the stopped call never ran');
  assert.ok(JSON.stringify(await store.read('s1')).includes(STOPPED_CALL), 'Codex resumed with the call answered as not run');
});
