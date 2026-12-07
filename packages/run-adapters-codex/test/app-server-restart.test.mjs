// Codex's app-server dying mid-turn (a kill, the kernel's OOM kill, a crash): the session rebuilds its drive from the
// log and a new app-server resumes the thread, as the Claude adapter restarts its CLI (harness.ts `Restart`,
// APP_SERVER_RESTARTS), and a call the dead one finished is answered from the log, never run again. One that dies every
// time ends the turn failed after the restarts, naming the exit. On the stand-in app-server (fake-app-server.mjs): no
// key, no network, no Codex.
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test as nodeTest } from 'node:test';
import { fileURLToPath } from 'node:url';
import { memorySessionStore } from '@parcha/agentrun-kernel/testing';
import { codexAdapter } from '@parcha/agentrun-harness-codex';

process.env.AGENTRUN_CODEX_STANDIN = '1';
const FAKE = fileURLToPath(new URL('./fake-app-server.mjs', import.meta.url));
const test = (name, fn) => nodeTest(name, { timeout: 60_000 }, fn);
const ROOT = mkdtempSync(join(tmpdir(), 'agentrun-codex-restart-'));
after(() => rmSync(ROOT, { recursive: true, force: true }));
const MODELS = { beforeRequest: async () => {}, afterRequest: async () => {} };

/** A session on the stand-in whose turns do `script`'s steps in order across its app-servers, and the count of turns it
 *  started (the script's place, kept beside it). */
async function session(t, script, tools = []) {
  const dir = mkdtempSync(join(ROOT, 's-'));
  const file = join(dir, 'script.json');
  writeFileSync(file, JSON.stringify(script));
  const logs = [];
  const codex = codexAdapter({
    model: 'luna-test',
    provider: { origin: 'https://provider.invalid', credential: () => 'provider-secret' },
    sessionsDir: join(dir, 'sessions'),
    standIn: { command: process.execPath, args: [FAKE], env: { FAKE_CODEX_SCRIPT: file } },
    log: (message, fields) => logs.push(`${message} ${JSON.stringify(fields ?? {})}`),
  });
  const spec = { key: 's1', label: 'root', system: [], tools, context: 'fresh' };
  const store = memorySessionStore();
  const events = [];
  const s = await codex.open(spec, { writer: await store.open(spec.key), models: MODELS, signal: new AbortController().signal, onEvent: (e) => events.push(e) });
  t.after(() => s.close());
  const started = () => (existsSync(`${file}.at`) ? Number(readFileSync(`${file}.at`, 'utf8')) : 0);
  return { s, events, logs, started };
}

test("app-server SIGKILLed mid-turn: a new one resumes the thread and the turn completes", async (t) => {
  const { s, events, logs, started } = await session(t, ['die', 'all done']);
  await s.send('Work.');
  const end = await s.turnEnd();
  assert.equal(end.status, 'completed', JSON.stringify({ end, logs }));
  assert.equal(started(), 2, 'the turn that died, then the one the new app-server resumed');
  assert.ok(logs.some((line) => /app-server exited mid-drive; the drive is rebuilt from the log/.test(line)), logs.join('\n'));
  assert.deepEqual(events.filter((e) => e.type === 'turn_end').map((e) => e.status), ['completed']);
  assert.equal(s.state, 'idle');
});

test("a host call app-server finished before it died is answered from the log on the resume, never run again", async (t) => {
  let calls = 0;
  const lookup = { name: 'lookup', description: 'Look a thing up.', inputSchema: { type: 'object', properties: { q: { type: 'string' } } }, replay: 'never', call: async () => ((calls += 1), { text: 'found' }) };
  const { s } = await session(t, ['call lookup {"q":"x"}', 'die', 'all done'], [lookup]);
  await s.send('Look it up.');
  assert.equal((await s.turnEnd()).status, 'completed');
  await s.send('Then stop.');
  const end = await s.turnEnd();
  assert.equal(end.status, 'completed', JSON.stringify(end));
  assert.equal(calls, 1, 'the call ran once, before the app-server died');
});

test("app-server that dies every time: restarted twice, then the turn fails naming its exit", async (t) => {
  const { s, started } = await session(t, ['die', 'die', 'die', 'never reached']);
  await s.send('Work.');
  const end = await s.turnEnd();
  assert.equal(end.status, 'failed', JSON.stringify(end));
  assert.match(end.error ?? '', /codex app-server exited \(SIGKILL\)/);
  assert.equal(started(), 3, 'the first app-server and two restarts, no more');
});
