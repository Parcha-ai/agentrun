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
async function session(t, script, tools = [], wrap = (writer) => writer, env = (dir) => ({}), answerLost) {
  const dir = mkdtempSync(join(ROOT, 's-'));
  const file = join(dir, 'script.json');
  writeFileSync(file, JSON.stringify(script));
  const logs = [];
  const codex = codexAdapter({
    model: 'luna-test',
    provider: { origin: 'https://provider.invalid', credential: () => 'provider-secret' },
    sessionsDir: join(dir, 'sessions'),
    standIn: { command: process.execPath, args: [FAKE], env: { FAKE_CODEX_SCRIPT: file, ...env(dir) } },
    log: (message, fields) => logs.push(`${message} ${JSON.stringify(fields ?? {})}`),
  });
  const spec = { key: 's1', label: 'root', system: [], tools, context: 'fresh' };
  const store = memorySessionStore();
  const events = [];
  const s = await codex.open(spec, { writer: wrap(await store.open(spec.key), logs), models: MODELS, signal: new AbortController().signal, onEvent: (e) => events.push(e), ...(answerLost ? { answerLost: (callId) => answerLost(events, callId) } : {}) });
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

test("the host is told every answer so far may be lost before the rebuilt drive runs a call", async (t) => {
  const lookup = { name: "lookup", description: "Look a thing up.", inputSchema: { type: "object", properties: {} }, replay: "never", call: async () => ({ text: "found" }) };
  const { s, events } = await session(t, ["die", "call lookup {}"], [lookup], undefined, undefined, (seen, callId) => seen.push({ type: "answer_lost", callId }));
  await s.send("Look it up.");
  assert.equal((await s.turnEnd()).status, "completed");
  const said = events.filter((e) => e.type === "answer_lost" || e.type === "tool_start").map((e) => e.type);
  assert.deepEqual(said, ["answer_lost", "tool_start"]);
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

for (const method of ['thread/start', 'turn/start']) {
  test(`app-server that dies while a ${method} waits on its answer is restarted too, never the turn failed with its restarts left`, async (t) => {
    const { s, logs, started } = await session(t, ['all done'], [], undefined, (dir) => ({ FAKE_CODEX_DIE_ON: `${method} ${join(dir, 'died')}` }));
    await s.send('Work.');
    const end = await s.turnEnd();
    assert.equal(end.status, 'completed', JSON.stringify({ end, logs }));
    assert.equal(started(), 1, 'the one turn, on the app-server started after the death');
    assert.equal(logs.filter((line) => /app-server exited mid-drive; the drive is rebuilt from the log/.test(line)).length, 1, logs.join('\n'));
  });
}

test("app-server that dies every time: restarted twice, then the turn fails naming its exit", async (t) => {
  const { s, started } = await session(t, ['die', 'die', 'die', 'never reached']);
  await s.send('Work.');
  const end = await s.turnEnd();
  assert.equal(end.status, 'failed', JSON.stringify(end));
  assert.match(end.error ?? '', /codex app-server exited \(SIGKILL\)/);
  assert.equal(started(), 3, 'the first app-server and two restarts, no more');
});

test("each turn has its own restarts: a turn after one that used both still restarts its app-server twice", async (t) => {
  const { s, started } = await session(t, ['die', 'die', 'turn one done', 'die', 'die', 'turn two done']);
  await s.send('One.');
  assert.equal((await s.turnEnd()).status, 'completed');
  await s.send('Two.');
  const end = await s.turnEnd();
  assert.equal(end.status, 'completed', JSON.stringify(end));
  assert.equal(started(), 6);
});

/** A writer whose reads once its app-server died (the rebuild's read of the log) wait for `gate`, or fail with `fail`. */
const heldAfterDeath = (gate, fail, reached) => (writer, logs) => ({
  ...writer,
  read: async () => {
    if (logs.some((line) => /app-server exited mid-drive/.test(line))) {
      reached?.();
      await gate;
      if (fail) throw new Error(fail);
    }
    return writer.read();
  },
});

for (const stop of ['interrupt', 'close']) {
  test(`${stop} during a drive rebuild stops the replacement before its first turn`, async (t) => {
    const gate = Promise.withResolvers();
    const reading = Promise.withResolvers();
    const wrap = heldAfterDeath(gate.promise, undefined, reading.resolve);
    const { s, started, events } = await session(t, ['die', 'silent'], [], wrap);
    await s.send('Work.');
    const result = s.turnEnd();
    try {
      assert.equal(await Promise.race([reading.promise, result]), undefined, 'rebuild reached the read');
      const stopping = s[stop]();
      if (stop === 'close') {
        assert.strictEqual(s.close(), stopping, 'both close callers await the very same promise');
        assert.equal(s.port('side'), undefined);
      }
      gate.resolve();
      await stopping;
    } finally {
      gate.resolve();
    }
    assert.deepEqual(await result, { status: 'interrupted' });
    assert.deepEqual(await s.turnEnd(), { status: 'interrupted' });
    assert.deepEqual(events.filter((e) => e.type === 'turn_end').map((e) => e.status), ['interrupted']);
    assert.equal(started(), 1, 'only the turn that died');
    assert.equal(s.state, 'open_turn');
  });
}

test("a rebuild whose read of the log fails ends the turn failed, saying so: never a rejection its host does not catch", async (t) => {
  const { s, events } = await session(t, ['die', 'all done'], [], heldAfterDeath(Promise.resolve(), 'the store is gone'));
  await s.send('Work.');
  const end = await s.turnEnd();
  assert.equal(end.status, 'failed', JSON.stringify(end));
  assert.match(end.error ?? '', /could not be rebuilt: the store is gone/);
  assert.deepEqual(events.filter((e) => e.type === 'turn_end').map((e) => e.status), ['failed']);
});
