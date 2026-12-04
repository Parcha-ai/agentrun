// A new session's Codex app-server starts at the session's open, not at its first message: the machine, the process and
// its `initialize` are done while the host still writes the run's first message, and the first turn runs on that
// process. Nothing of the run's input reaches it before the send: the thread and its turn start after it. A session that
// ends before its first message (closed, or its host's signal) leaves no app-server and no model proxy behind. A session
// that already has a thread (a later claim, a resumed run) starts its app-server at its send, as before.
//
// On the stand-in app-server (fake-app-server.mjs), which logs every line it receives with when and in which process
// (FAKE_CODEX_FRAMES), its model requests through the session's proxy to a scripted provider. No network, no Codex.
import assert from 'node:assert/strict';
import { AsyncLocalStorage } from 'node:async_hooks';
import { chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { getEventListeners } from 'node:events';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { processAlive } from '@parcha/agentrun-kernel/host';
import { memorySessionStore } from '@parcha/agentrun-kernel/testing';
import { codexAdapter } from '@parcha/agentrun-harness-codex';
import { localMachine } from '../dist/host/machine.js';

process.env.AGENTRUN_CODEX_STANDIN = '1';
const FAKE = fileURLToPath(new URL('./fake-app-server.mjs', import.meta.url));
const ROOT = mkdtempSync(join(tmpdir(), 'agentrun-codex-open-'));
after(() => rmSync(ROOT, { recursive: true, force: true }));
let n = 0;

/** A Codex adapter on the stand-in, its frames in `frames`, its model a provider that answers every request with
 *  `credential`. `env`: more of the stand-in's switches; `log`: the adapter's log. */
function adapter(credential = () => 'provider-secret', { env = {}, log } = {}) {
  const dir = mkdtempSync(join(ROOT, `t${n++}-`));
  const frames = join(dir, 'frames.jsonl');
  const sessions = join(dir, 'sessions');
  const fetch = async () => {
    const events = [{ delta: 'ok' }, { delta: '', type: 'response.completed', response: { usage: { input_tokens: 12, output_tokens: 3 } } }];
    return new Response(`${events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join('')}data: [DONE]\n\n`, { status: 200, headers: { 'content-type': 'text/event-stream' } });
  };
  const codex = codexAdapter({
    model: 'luna-test',
    provider: { origin: 'https://provider.invalid', credential },
    price: (_model, usage) => (usage.input + usage.output) / 1e6,
    sessionsDir: sessions,
    standIn: { command: process.execPath, args: [FAKE], env: { FAKE_CODEX_MODEL: 'remote', FAKE_CODEX_FRAMES: frames, ...env } },
    fetch,
    ...(log ? { log } : {}),
  });
  /** Every line the stand-ins received so far, in order. */
  const received = () => (existsSync(frames) ? readFileSync(frames, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line)) : []);
  /** The session's model proxy, as Codex was told it (its config.toml): the one session under `sessions`. */
  const proxyUrl = () => {
    const [own] = readdirSync(sessions);
    return /base_url\s*=\s*"([^"]+)"/.exec(readFileSync(join(sessions, own, 'codex-home', 'config.toml'), 'utf8'))?.[1];
  };
  /** The one session's CODEX_HOME under `sessions`. */
  const codexHome = () => join(sessions, readdirSync(sessions)[0], 'codex-home');
  return { codex, received, proxyUrl, codexHome };
}

const spec = (key = 'step:early') => ({ key, label: 'early', system: ['Answer briefly.'], tools: [], context: 'fresh' });
const models = { beforeRequest: async () => {}, afterRequest: async () => {} };
const io = async (store, key, signal = new AbortController().signal) => ({ writer: await store.open(key), models, signal, onEvent: () => {} });

const until = async (done, what, ms = 10_000) => {
  const end = Date.now() + ms;
  for (;;) {
    const value = done();
    if (value) return value;
    if (Date.now() > end) throw new Error(`not within ${ms} ms: ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
};
const methods = (frames) => frames.map((f) => f.frame.method ?? 'response');
const initialized = (frames) => frames.find((f) => f.frame.method === 'initialized');

test("a new session's app-server starts and is initialized at open, and its first message reaches that process only after the send", async (t) => {
  const { codex, received } = adapter();
  const store = memorySessionStore();
  const session = await codex.open(spec(), await io(store, 'step:early'));
  t.after(() => session.close());
  assert.equal(session.state, 'new');
  const ready = await until(() => initialized(received()), "the app-server is initialized before the session's first message");
  // Up to the send: the process's start and nothing of the run's.
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.deepEqual(methods(received()), ['initialize', 'initialized'], 'only the handshake before the first message');
  const MESSAGE = 'early-start-message-7f3a';
  const sentAt = Date.now();
  await session.send(MESSAGE);
  const ended = await session.turnEnd();
  assert.equal(ended.status, 'completed', JSON.stringify(ended));
  const frames = received();
  const carrying = frames.filter((f) => JSON.stringify(f.frame).includes(MESSAGE));
  assert.ok(carrying.length >= 1, 'the message reached the app-server');
  for (const f of carrying) assert.ok(f.at >= sentAt, `${f.frame.method} carried the message ${sentAt - f.at} ms before the send`);
  for (const f of frames.filter((one) => ['thread/start', 'turn/start'].includes(one.frame.method))) assert.ok(f.at >= sentAt, `${f.frame.method} before the send`);
  // The first turn ran on the process started at open: one start, one process.
  assert.equal(frames.filter((f) => f.frame.method === 'initialize').length, 1, methods(frames).join(' '));
  assert.deepEqual([...new Set(frames.map((f) => f.pid))], [ready.pid], 'the turn ran on the process started at open');
});

test("the provider's credential is read in the send's async context, not the open's, though the session's proxy started at open", async (t) => {
  const als = new AsyncLocalStorage();
  const read = [];
  const { codex, received } = adapter(() => (read.push(als.getStore()), 'provider-secret'));
  const store = memorySessionStore();
  const session = await als.run('open', async () => codex.open(spec(), await io(store, 'step:early')));
  t.after(() => session.close());
  await until(() => initialized(received()), 'the app-server is initialized at open');
  await als.run('send', () => session.send('the message'));
  assert.equal((await session.turnEnd()).status, 'completed');
  assert.ok(read.length > 0, 'the credential was read');
  assert.deepEqual([...new Set(read)], ['send'], 'each read in the context of the send');
});

test('what the app-server says between its start at open and the first message reaches the drive that takes it', async (t) => {
  const NOTE = 'start-note-not-json-5c1e';
  const logged = [];
  const { codex, received } = adapter(undefined, { env: { FAKE_CODEX_SAY_AT_START: NOTE }, log: (message, fields) => logged.push({ message, fields }) });
  const store = memorySessionStore();
  const session = await codex.open(spec(), await io(store, 'step:early'));
  t.after(() => session.close());
  await until(() => initialized(received()), 'the app-server is initialized at open');
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.equal(logged.filter((l) => JSON.stringify(l).includes(NOTE)).length, 0, 'no drive has it before the send');
  await session.send('the message');
  assert.equal((await session.turnEnd()).status, 'completed');
  const said = logged.filter((l) => JSON.stringify(l).includes(NOTE));
  assert.equal(said.length, 1, JSON.stringify(said));
  assert.equal(said[0].message, 'codex: stdout noise');
});

for (const how of ['closed', 'stopped by its host']) {
  test(`a session ${how} before its first message leaves no app-server and no model proxy`, async (t) => {
    const { codex, received, proxyUrl } = adapter();
    const store = memorySessionStore();
    const host = new AbortController();
    const session = await codex.open(spec(), await io(store, 'step:early', host.signal));
    t.after(() => session.close());
    const ready = await until(() => initialized(received()), 'the app-server is initialized at open');
    assert.ok(processAlive(ready.pid), 'the app-server runs');
    const url = proxyUrl();
    assert.ok(url, "Codex's config names the session's proxy");
    if (how === 'closed') {
      await session.close();
      // A close waits for its early start to end: the process is gone when it returns.
      assert.equal(processAlive(ready.pid), false, 'the app-server is gone when the close returns');
    } else host.abort(new Error('the run ended'));
    await until(() => !processAlive(ready.pid), 'the app-server is gone', 5_000);
    let reached = true;
    for (const end = Date.now() + 5_000; reached && Date.now() < end; await new Promise((resolve) => setTimeout(resolve, 50))) {
      reached = await fetch(`${new URL(url).origin}/`).then(() => true, () => false);
    }
    assert.equal(reached, false, "the session's model proxy is closed");
    assert.deepEqual(methods(received()), ['initialize', 'initialized'], 'nothing but the handshake ever reached it');
  });
}

test('a session that already has a thread starts its app-server at its send, as before', async (t) => {
  const { codex, received } = adapter();
  const store = memorySessionStore();
  const first = await codex.open(spec(), await io(store, 'step:early'));
  t.after(() => first.close());
  await first.send('the first message');
  assert.equal((await first.turnEnd()).status, 'completed');
  await first.close();
  const before = received().length;
  const later = await codex.open(spec(), await io(store, 'step:early'));
  t.after(() => later.close());
  assert.equal(later.state, 'idle');
  await new Promise((resolve) => setTimeout(resolve, 500));
  assert.equal(received().length, before, 'no app-server started for a session with a thread before its message');
  const sentAt = Date.now();
  await later.send('the second message');
  assert.equal((await later.turnEnd()).status, 'completed');
  const resumed = received().slice(before);
  assert.equal(resumed[0]?.frame.method, 'initialize');
  assert.ok(resumed[0].at >= sentAt, 'started at the send');
  assert.ok(methods(resumed).includes('thread/resume'), methods(resumed).join(' '));
});

test("a second close before the first message waits, as the first does, for the session's app-server to be gone", async () => {
  const { codex, received } = adapter();
  const store = memorySessionStore();
  const session = await codex.open(spec(), await io(store, 'step:early'));
  const ready = await until(() => initialized(received()), 'the app-server is initialized at open');
  const first = session.close();
  await session.close();
  assert.equal(processAlive(ready.pid), false, 'the app-server is gone when the second close returns');
  await first;
});

test('an app-server started at open that ended before the first message is not used: the first turn runs on a fresh start', async (t) => {
  const { codex, received } = adapter();
  const store = memorySessionStore();
  const session = await codex.open(spec(), await io(store, 'step:early'));
  t.after(() => session.close());
  const ready = await until(() => initialized(received()), 'the app-server is initialized at open');
  process.kill(ready.pid, 'SIGKILL');
  await until(() => !processAlive(ready.pid), 'the early app-server is gone', 5_000);
  // Its end reaches the session (its pipes close) before the message is sent.
  await new Promise((resolve) => setTimeout(resolve, 200));
  await session.send('the message');
  const ended = await session.turnEnd();
  assert.equal(ended.status, 'completed', JSON.stringify(ended));
  const frames = received();
  const pids = [...new Set(frames.filter((f) => f.frame.method === 'initialize').map((f) => f.pid))];
  assert.equal(pids.length, 2, `a fresh start after the early one ended: ${methods(frames).join(' ')}`);
  const turn = frames.find((f) => f.frame.method === 'turn/start');
  assert.ok(turn && turn.pid !== ready.pid, 'the turn ran on the fresh process');
});

test('a drive whose setup throws after it took the start made at open leaves no app-server and no model proxy', async (t) => {
  const { codex, received, proxyUrl } = adapter();
  const store = memorySessionStore();
  // The tool's schema throws when it is written out, once armed: after the open's checks, at the drive's first look at its
  // tools (the turn's budget, which a session with a known window keeps), before the drive's own start of anything.
  let armed = false;
  const inputSchema = { type: 'object', properties: { q: { type: 'string' } } };
  Object.defineProperty(inputSchema, 'toJSON', { enumerable: false, value: () => {
    if (armed) throw new Error('schema-written-out-7b2d');
    const { toJSON: _, ...plain } = inputSchema;
    return plain;
  } });
  const tool = { name: 'lookup', description: 'Looks a thing up.', inputSchema, replay: 'safe', call: async () => ({ text: 'ok' }) };
  const session = await codex.open({ ...spec(), tools: [tool], contextWindow: 100_000 }, await io(store, 'step:early'));
  t.after(() => session.close());
  const ready = await until(() => initialized(received()), 'the app-server is initialized at open');
  const url = proxyUrl();
  armed = true;
  const failed = await session.send('the message').then(() => session.turnEnd()).then((end) => end, (err) => ({ status: 'threw', error: String(err?.message ?? err) }));
  assert.match(JSON.stringify(failed), /schema-written-out-7b2d/, 'the drive failed on its setup');
  await until(() => !processAlive(ready.pid), 'the app-server started at open is gone', 5_000);
  let reached = true;
  for (const end = Date.now() + 5_000; reached && Date.now() < end; await new Promise((resolve) => setTimeout(resolve, 50))) {
    reached = await fetch(`${new URL(url).origin}/`).then(() => true, () => false);
  }
  assert.equal(reached, false, "the session's model proxy is closed");
});


test("an open stopped while its start is attaching wipes nothing: a live session's codex-home on the same folder stays", async (t) => {
  const { codex, received, codexHome } = adapter();
  const store = memorySessionStore();
  const live = await codex.open(spec(), await io(store, 'step:early'));
  t.after(() => live.close());
  await until(() => initialized(received()), "the live session's app-server is initialized");
  // A file of the live session's own in its codex-home (a wipe takes it; a rewrite of the config would not bring it back).
  const mark = join(codexHome(), 'live-mark');
  writeFileSync(mark, 'live');
  // A late open of the same session (its folder is the live one's), stopped before its start reached the folder.
  const late = new AbortController();
  const second = await codex.open(spec(), await io(store, 'step:early', late.signal));
  late.abort(new Error('the late open was stopped'));
  t.after(() => second.close());
  await new Promise((resolve) => setTimeout(resolve, 1_000));
  assert.equal(readdirSync(join(codexHome(), '..', '..')).length, 1, 'both opens are on the one session folder');
  assert.ok(existsSync(mark), "the stopped open wiped the live session's codex-home");
});

/** Every abort listener added on any signal while `body` runs, less the ones taken off again: where each was added. */
async function listenersLeft(body) {
  const added = new Map();
  const { addEventListener: add, removeEventListener: remove } = AbortSignal.prototype;
  AbortSignal.prototype.addEventListener = function (type, fn, opts) {
    if (type === 'abort') added.set(fn, { signal: this, fn, at: new Error().stack.split('\n').slice(2, 5).join(' | ') });
    return add.call(this, type, fn, opts);
  };
  AbortSignal.prototype.removeEventListener = function (type, fn, opts) {
    if (type === 'abort' && added.get(fn)?.signal === this) added.delete(fn);
    return remove.call(this, type, fn, opts);
  };
  const live = () => [...added.values()].filter((l) => !l.signal.aborted);
  try {
    await body(live);
  } finally {
    AbortSignal.prototype.addEventListener = add;
    AbortSignal.prototype.removeEventListener = remove;
  }
  // A once listener that ran is gone too.
  return live().map((l) => l.at);
}

/** The abort listener a session's start at open puts on its drive's signal carries this mark (harness.ts). */
const EARLY_START_LISTENER = Symbol.for('agentrun.codex.early-start-listener');

test("a session leaves no abort listener behind once its drive took the start made at open, or once it closed before", async (t) => {
  const { codex, received } = adapter();
  const store = memorySessionStore();
  const host = new AbortController();
  const taken = await listenersLeft(async (live) => {
    const session = await codex.open(spec('step:taken'), await io(store, 'step:taken', host.signal));
    t.after(() => session.close());
    await until(() => initialized(received()), 'the app-server is initialized at open');
    // Seen while the start waits for its drive: a mark the harness stopped putting would make the check below vacuous.
    const sawEarly = live().some((l) => l.fn[EARLY_START_LISTENER]);
    await session.send('the message');
    assert.equal((await session.turnEnd()).status, 'completed');
    // The session lives on for its next turns: the start's listener went when its drive took the start.
    assert.equal(sawEarly, true, "the open's start put its mark on its listener");
    assert.deepEqual(live().filter((l) => l.fn[EARLY_START_LISTENER]).map((l) => l.at), [], "the open's start still listens on the drive's signal after its drive took it");
    await session.close();
  });
  assert.deepEqual(taken, [], 'listeners left after a taken start and a close');
  const letGo = await listenersLeft(async () => {
    const session = await codex.open(spec('step:closed'), await io(store, 'step:closed', host.signal));
    t.after(() => session.close());
    await until(() => received().filter((f) => f.frame.method === 'initialized').length === 2, 'the second app-server is initialized at open');
    await session.close();
  });
  assert.deepEqual(letGo, [], 'listeners left after a start let go at close');
  assert.equal(getEventListeners(host.signal, 'abort').length, 0, "the host's signal holds nothing of either session");
});

test("a machine whose model proxy can't be set up refuses only once its catalog read has ended", async (t) => {
  const dir = mkdtempSync(join(ROOT, `m${n++}-`));
  const pidFile = join(dir, 'catalog.pid');
  // A "codex" that answers `debug models --bundled` after 800 ms, its pid written first.
  const slow = join(dir, 'codex');
  writeFileSync(slow, `#!${process.execPath}\nrequire('node:fs').writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));\nsetTimeout(() => process.stdout.write(JSON.stringify({ models: [{ slug: 'm' }] })), 800);\n`);
  chmodSync(slow, 0o755);
  const unhandled = [];
  const onUnhandled = (reason) => unhandled.push(reason);
  process.on('unhandledRejection', onUnhandled);
  t.after(() => process.off('unhandledRejection', onUnhandled));
  const acquire = localMachine({ dir: join(dir, 'session'), catalog: { command: slow }, proxy: { hooks: models, tools: [] } });
  const ctx = { signal: new AbortController().signal, runId: 'run-m', halt: () => {} };
  // A route with no models: building the proxy's policy throws, synchronously, while the catalog read runs.
  const model = { options: { target: 'https://provider.invalid', credential: async () => 'k' } };
  await assert.rejects(acquire({ ctx, model }));
  const pid = await until(() => existsSync(pidFile) && Number(readFileSync(pidFile, 'utf8')), 'the catalog read started');
  assert.equal(processAlive(pid), false, 'the catalog read still runs after the machine refused');
  // The read's end is past (its process is gone): a rejection it left unhandled is reported by the turn after this one.
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(unhandled.map(String), []);
});
