// The Codex adapter behind createHarnessRunner, as a DSL host runs it, on the stand-in app-server (fake-app-server.mjs)
// with its model requests going through the session's real proxy to a scripted provider. No network, no Codex binary.
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { runWorkflow } from '@parcha/agentrun-dsl';
import { createHarnessRunner, RUNNER_RECORDS } from '@parcha/agentrun-kernel';
import { foldSession, openDrive, pendingSubmissions } from '@parcha/agentrun-kernel/kernel';
import { NativeJournal, placeSubmissions, settleTurn, toolBridge, transcriptOf } from '@parcha/agentrun-kernel/process';
import { memorySessionStore } from '@parcha/agentrun-kernel/testing';
import { CODEX_INSTALL, CODEX_VERSION, CodexNotInstalled, CodexPinMismatch, codexAdapter } from '@parcha/agentrun-harness-codex';
import { findCodex } from '../dist/binary.js';
import { codeMode, waitStoppedText, withOutputKind } from '../dist/code-mode.js';
import { verifyCodexBinary } from '../dist/verify.js';
import { repairOutput } from '../dist/harness.js';
import { finishedLong } from './fixtures/finished-long.mjs';

process.env.AGENTRUN_CODEX_STANDIN = '1';
const FAKE = fileURLToPath(new URL('./fake-app-server.mjs', import.meta.url));
const ROOT = mkdtempSync(join(tmpdir(), 'agentrun-codex-'));
after(() => rmSync(ROOT, { recursive: true, force: true }));
let n = 0;
const scratch = () => mkdtempSync(join(ROOT, `t${n++}-`));

/** The follow-up 'and now?' after a stopped 'go', as it is placed and sent: the stopped prompt, its line, then its own. */
const CARRIED = 'go\n\n(The message above was stopped before any work on it began.)\n\nand now?';
const SCHEMAS = { Out: { type: 'object', required: ['answer'], properties: { answer: { type: 'string' } }, additionalProperties: false } };
const doc = (root) => ({ v: 2, name: 'codex', schemas: SCHEMAS, output: { schemaId: 'Out', path: 'final' }, root });
const agent = (extra = {}) => ({ node: 'agent', label: 'task', instructions: 'Answer.', out: 'Out', as: 'final', ...extra });

/** The provider: every request it gets, answered with a short stream that ends with its usage. */
function provider() {
  const seen = [];
  const fetch = async (url, init) => {
    seen.push({ url, headers: { ...init.headers }, body: JSON.parse(init.body) });
    const events = [{ delta: 'ok' }, { delta: '', type: 'response.completed', response: { usage: { input_tokens: 12, output_tokens: 3 } } }];
    return new Response(`${events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join('')}data: [DONE]\n\n`, { status: 200, headers: { 'content-type': 'text/event-stream' } });
  };
  return { seen, fetch };
}

/** A Codex adapter on the stand-in, whose turns follow `script`. */
function adapter(script, extra = {}) {
  const dir = scratch();
  const file = join(dir, 'script.json');
  writeFileSync(file, JSON.stringify(script));
  const p = provider();
  const a = codexAdapter({
    model: 'luna-test',
    provider: { origin: 'https://provider.invalid', credential: () => 'provider-secret' },
    price: (_model, usage) => (usage.input + usage.output) / 1e6,
    sessionsDir: join(dir, 'sessions'),
    standIn: { command: process.execPath, args: [FAKE], env: { FAKE_CODEX_MODEL: 'remote', FAKE_CODEX_SCRIPT: file, ...(extra.standInEnv ?? {}) } },
    fetch: p.fetch,
    ...Object.fromEntries(Object.entries(extra).filter(([k]) => k !== 'standInEnv')),
  });
  return { adapter: a, provider: p };
}

test('a DSL agent node runs on Codex: the host tool, then submit, through the proxy to the provider', async () => {
  const calls = [];
  const lookup = { name: 'lookup', description: 'Look a thing up.', inputSchema: { type: 'object', properties: { q: { type: 'string' } } }, replay: 'safe', call: async (args) => { calls.push(args); return { text: 'found' }; } };
  const { adapter: codex, provider: p } = adapter(['call lookup {"q":"x"}', 'call submit {"value":{"answer":"found"}}']);
  const store = memorySessionStore();
  const events = [];
  const runNode = createHarnessRunner(codex, { store, tools: [lookup], onEvent: (e) => events.push(e) });
  const result = await runWorkflow(doc(agent({ tools: ['lookup'] })), {}, { runNode });

  assert.equal(result.status, 'complete', JSON.stringify(result.error ?? null));
  assert.deepEqual(result.output, { answer: 'found' });
  assert.deepEqual(calls, [{ q: 'x' }]);
  assert.deepEqual(events.filter((e) => e.type === 'tool_start').map((e) => e.name), ['lookup', 'submit']);
  // Every request went to the provider's one route, with its key, the session's model, and nothing stored.
  assert.ok(p.seen.length >= 2);
  for (const r of p.seen) {
    assert.equal(r.url, 'https://provider.invalid/v1/responses');
    assert.equal(r.headers.authorization, 'Bearer provider-secret');
    assert.equal(r.body.model, 'luna-test');
    assert.equal(r.body.store, false);
  }
  // Each request was admitted by the runner before it left, and its cost came back.
  const [key] = store.keys();
  const records = await store.read(key);
  assert.equal(records.filter((r) => r.kind === RUNNER_RECORDS.request).length, p.seen.length);
  assert.deepEqual(records.filter((r) => r.kind === RUNNER_RECORDS.turn).map((r) => r.data.usd), p.seen.map(() => 15 / 1e6));
});

test('the tools offered to the model are noted by name as the provider was sent them, once while they stay the same', async () => {
  const sent = [];
  const calls = [['lookup', '{"q":"x"}'], ['submit', '{"value":{"answer":"found"}}']];
  const fetch = async (_url, init) => {
    const { tools } = JSON.parse(init.body);
    const [name, args] = calls[Math.min(sent.length, calls.length - 1)];
    sent.push(tools.map((tool) => tool.name).sort());
    const events = [
      { type: 'response.output_item.done', item: { type: 'function_call', name, arguments: args, call_id: `call_${sent.length}` } },
      { type: 'response.completed', response: { usage: { input_tokens: 12, output_tokens: 3 } } },
    ];
    return new Response(`${events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join('')}data: [DONE]\n\n`, { status: 200, headers: { 'content-type': 'text/event-stream' } });
  };
  const lookup = { name: 'lookup', description: 'Look a thing up.', inputSchema: { type: 'object', properties: { q: { type: 'string' } } }, replay: 'safe', call: async () => ({ text: 'found' }) };
  const { adapter: codex } = adapter([], { fetch, standInEnv: { FAKE_CODEX_MODEL: 'responses' } });
  const store = memorySessionStore();
  const result = await runWorkflow(doc(agent({ tools: ['lookup'] })), {}, { runNode: createHarnessRunner(codex, { store, tools: [lookup] }) });

  assert.equal(result.status, 'complete', JSON.stringify(result.error ?? null));
  assert.ok(sent.length >= 2);
  assert.deepEqual(sent, sent.map(() => ['lookup', 'submit']));
  const noted = (await store.read(store.keys()[0])).filter((r) => r.kind === RUNNER_RECORDS.request).map((r) => r.data.offered);
  assert.deepEqual(noted, sent.map((names, at) => (at === 0 ? names : undefined)));
});

test("a stop while a stopped turn's recovery opens its session again stops that turn too, and it can be recovered after", async () => {
  const dir = scratch();
  const file = join(dir, 'script.json');
  writeFileSync(file, JSON.stringify(['call charge {"amount":5}']));
  const codex = codexAdapter({
    model: 'luna-test',
    provider: { origin: 'https://provider.invalid', credential: () => 'provider-secret' },
    sessionsDir: join(dir, 'sessions'),
    standIn: { command: process.execPath, args: [FAKE], env: { FAKE_CODEX_SCRIPT: file } },
  });
  let inside;
  const reached = new Promise((resolve) => { inside = resolve; });
  const charge = { name: 'charge', description: 'Charge the card.', inputSchema: { type: 'object' }, replay: 'never', call: (_args, { signal }) => { inside(); return new Promise((_, reject) => signal.addEventListener('abort', () => reject(new Error('cut')), { once: true })); } };
  const spec = { key: 'step:two-stops', label: 'pay', system: [], tools: [charge], context: 'fresh' };
  const store = memorySessionStore();
  const a = await codex.open(spec, { writer: await store.open(spec.key), models: { beforeRequest: async () => {}, afterRequest: async () => {} }, signal: new AbortController().signal, onEvent: () => {} });
  await a.send('pay');
  await reached;
  await a.interrupt();
  assert.equal(a.state, 'open_turn');
  const recovering = a.recover();
  await a.interrupt();
  await recovering;
  assert.equal((await a.turnEnd()).status, 'interrupted');
  assert.equal(a.state, 'open_turn');
  await a.recover();
  assert.equal((await a.turnEnd()).status, 'completed');
  await a.close();
});

test("a crash inside a never tool's call: the next process recovers the turn, and the call is reported, never run again", async () => {
  const dir = scratch();
  const file = join(dir, 'script.json');
  writeFileSync(file, JSON.stringify(['call charge {"amount":5}']));
  const codex = codexAdapter({
    model: 'luna-test',
    provider: { origin: 'https://provider.invalid', credential: () => 'provider-secret' },
    sessionsDir: join(dir, 'sessions'),
    standIn: { command: process.execPath, args: [FAKE], env: { FAKE_CODEX_SCRIPT: file } },
  });
  let charged = 0;
  let inside;
  const reached = new Promise((resolve) => { inside = resolve; });
  const charge = { name: 'charge', description: 'Charge the card.', inputSchema: { type: 'object' }, replay: 'never', call: (_args, { signal }) => { charged += 1; inside(); return new Promise((_, reject) => signal.addEventListener('abort', () => reject(new Error('cut')), { once: true })); } };
  const spec = { key: 'step:s1', label: 'pay', system: [], tools: [charge], context: 'fresh' };
  const store = memorySessionStore();
  const models = { beforeRequest: async () => {}, afterRequest: async () => {} };

  // The first process: the call starts, then the process dies (its signal), with no outcome written.
  const first = new AbortController();
  const a = await codex.open(spec, { writer: await store.open(spec.key), models, signal: first.signal, onEvent: () => {} });
  assert.equal(a.state, 'new');
  await a.send('pay');
  await reached;
  first.abort(new Error('the process died'));
  assert.equal((await a.turnEnd()).status, 'interrupted');
  await a.close();

  // The next process: the turn is open; recovering it reports the call interrupted and does not run it again.
  const b = await codex.open(spec, { writer: await store.open(spec.key), models, signal: new AbortController().signal, onEvent: () => {} });
  assert.equal(b.state, 'open_turn');
  await b.recover();
  assert.equal((await b.turnEnd()).status, 'completed');
  assert.equal(b.state, 'idle');
  await b.close();
  assert.equal(charged, 1, 'the charge ran once');
  const records = await store.read('step:s1');
  const ended = records.filter((r) => r.kind === 'kernel.end').map((r) => r.data);
  assert.ok(ended.some((e) => e.status === 'failed' && e.error?.interrupted === true), JSON.stringify(ended));
});

/** A Codex adapter on the stand-in for a bare session (no provider traffic): its turns follow `script`. */
function bare(script, sessionsDir) {
  const dir = scratch();
  const file = join(dir, 'script.json');
  writeFileSync(file, JSON.stringify(script));
  return codexAdapter({
    model: 'luna-test',
    provider: { origin: 'https://provider.invalid', credential: () => 'provider-secret' },
    sessionsDir: sessionsDir ?? join(dir, 'sessions'),
    standIn: { command: process.execPath, args: [FAKE], env: { FAKE_CODEX_SCRIPT: file } },
  });
}
const MODELS = { beforeRequest: async () => {}, afterRequest: async () => {} };
const until = async (done, what, ms = 15_000) => {
  const end = Date.now() + ms;
  while (!(await done())) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
};

/** The calls in the session's Codex rollout that have no output line: what the next turn's history would hold unanswered. */
function unansweredCalls(sessionsDir) {
  const files = readdirSync(sessionsDir, { recursive: true }).filter((f) => /rollout-.*\.jsonl$/.test(String(f)));
  assert.equal(files.length, 1, 'one rollout');
  const items = readFileSync(join(sessionsDir, String(files[0])), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)).filter((l) => l.type === 'response_item').map((l) => l.payload);
  const answered = new Set(items.filter((i) => i.type === 'function_call_output').map((i) => i.call_id));
  return items.filter((i) => i.type === 'function_call' && !answered.has(i.call_id)).map((i) => i.call_id);
}

/** A session whose turn a crash cut off inside a never call of `toolName`, with the turn then closed in the log (as a settle does), and a new send. */
async function crashThenClosedThenSend(toolName) {
  const dir = scratch();
  const file = join(dir, 'script.json');
  writeFileSync(file, JSON.stringify([`call ${toolName} {"amount":5}`, 'next']));
  const codex = codexAdapter({
    model: 'luna-test',
    provider: { origin: 'https://provider.invalid', credential: () => 'provider-secret' },
    sessionsDir: join(dir, 'sessions'),
    standIn: { command: process.execPath, args: [FAKE], env: { FAKE_CODEX_SCRIPT: file } },
  });
  let charged = 0;
  let inside;
  const reached = new Promise((resolve) => { inside = resolve; });
  const charge = { name: toolName, description: 'Charge the card.', inputSchema: { type: 'object' }, replay: 'never', call: (_args, { signal }) => { charged += 1; inside(); return new Promise((_, reject) => signal.addEventListener('abort', () => reject(new Error('cut off')), { once: true })); } };
  const spec = { key: 'step:repair', label: 'pay', system: [], tools: [charge], context: 'fresh' };
  const store = memorySessionStore();
  const models = { beforeRequest: async () => {}, afterRequest: async () => {} };

  const first = new AbortController();
  const a = await codex.open(spec, { writer: await store.open(spec.key), models, signal: first.signal, onEvent: () => {} });
  await a.send('pay');
  await reached;
  first.abort(new Error('the process died'));
  assert.equal((await a.turnEnd()).status, 'interrupted');
  await a.close();
  assert.equal(unansweredCalls(join(dir, 'sessions')).length, 1, 'the crash left the call without an output in the rollout');

  // The turn is closed in the log without resuming it, as a settle does: the next open has no open turn, so no recovery note.
  const closing = await openDrive({ writer: await store.open(spec.key), signal: new AbortController().signal });
  const journal = new NativeJournal(closing);
  journal.message({ type: 'turn', status: 'interrupted' });
  await journal.flush();

  const b = await codex.open(spec, { writer: await store.open(spec.key), models, signal: new AbortController().signal, onEvent: () => {} });
  assert.equal(b.state, 'idle', 'no open turn, so no recovery note');
  await b.send('next');
  assert.equal((await b.turnEnd()).status, 'completed');
  await b.close();
  return { charged, dir };
}

test("a crash inside a never tool's call, then the turn closed in the log: the next send answers the dangling call from the log before the new turn, and the call is never run again", async () => {
  const { charged, dir } = await crashThenClosedThenSend('charge');
  assert.equal(charged, 1, 'the cut call is never run again');
  assert.deepEqual(unansweredCalls(join(dir, 'sessions')), [], 'every call in the history the new turn sends has its output');
});

test('a host tool named exec is a function call: the repair answers it with the generic output, never as code mode\'s exec', async () => {
  const { charged, dir } = await crashThenClosedThenSend('exec');
  assert.equal(charged, 1);
  assert.deepEqual(unansweredCalls(join(dir, 'sessions')), [], 'its function call has a function_call_output');
});

test("an interrupt while a never tool's outcome is still being written: the next turn's drive folds the outcome, never takes it for abandoned", async () => {
  let charged = 0;
  const charge = { name: 'charge', description: 'Charge the card.', inputSchema: { type: 'object' }, replay: 'never', call: async () => { charged += 1; return { text: 'paid' }; } };
  const spec = { key: 'step:reopen', label: 'pay', system: [], tools: [charge], context: 'fresh' };
  const store = memorySessionStore();
  const raw = await store.open(spec.key);
  // The session's writer, with the charge's outcome append held, as a slow store holds it.
  const charges = new Set();
  let release;
  let held = false;
  const writer = { key: raw.key, sync: () => raw.sync(), read: () => raw.read(), append: async (records) => {
    for (const r of records) if (r.kind === 'kernel.start' && r.data.name === 'tool.charge') charges.add(r.data.stepId);
    if (!held && records.some((r) => r.kind === 'kernel.end' && charges.has(r.data.stepId))) { held = true; await new Promise((resolve) => { release = resolve; }); }
    return raw.append(records);
  } };
  const session = await bare(['call charge {"amount":5}', 'hello']).open(spec, { writer, models: MODELS, signal: new AbortController().signal, onEvent: () => {} });
  await session.send('pay');
  await until(() => held, 'the charge outcome in flight');
  // The interrupt halts the drive and the next turn opens a new one on the same writer, while the outcome is still held.
  const next = (async () => { await session.interrupt(); await session.send('and then?'); return session.turnEnd(); })();
  await new Promise((resolve) => setTimeout(resolve, 300));
  release();
  await next;
  await session.close();
  assert.equal(charged, 1, 'the charge ran once');
  const outcome = [...foldSession(spec.key, await raw.read()).effects.values()].find((e) => e.name === 'tool.charge');
  assert.equal(outcome?.status, 'completed', `the charge ran and paid, but the log says ${outcome?.status}${outcome?.error ? ` (${outcome.error.message.slice(0, 60)})` : ''}`);
});

test('the same call delivered twice runs its tool once, and both deliveries are answered with the one result', async () => {
  for (const replay of ['never', 'safe']) {
    let ran = 0;
    const charge = { name: 'charge', description: 'Charge the card.', inputSchema: { type: 'object' }, replay, call: async () => { ran += 1; await new Promise((resolve) => setTimeout(resolve, 30)); return { text: 'paid' }; } };
    const spec = { key: `step:twice-${replay}`, label: 'pay', system: [], tools: [charge], context: 'fresh' };
    const store = memorySessionStore();
    const session = await bare(['twice charge {"amount":5}']).open(spec, { writer: await store.open(spec.key), models: MODELS, signal: new AbortController().signal, onEvent: () => {} });
    await session.send('pay');
    assert.equal((await session.turnEnd()).status, 'completed', replay);
    await session.close();
    assert.equal(ran, 1, `a ${replay} tool ran once for one call id`);
    const calls = [...foldSession(spec.key, await store.read(spec.key)).effects.values()].filter((e) => e.name === 'tool.charge');
    assert.deepEqual(calls.map((e) => e.status), ['completed'], replay);
  }
});

test('a fresh box recovers a crashed never call from the session store alone, and does not run it again', async () => {
  let charged = 0;
  let inside;
  const reached = new Promise((resolve) => { inside = resolve; });
  const charge = { name: 'charge', description: 'Charge the card.', inputSchema: { type: 'object' }, replay: 'never', call: (_args, { signal }) => { charged += 1; inside(); return new Promise((_, reject) => signal.addEventListener('abort', () => reject(new Error('cut')), { once: true })); } };
  const spec = { key: 'step:fresh-box', label: 'pay', system: [], tools: [charge], context: 'fresh' };
  const store = memorySessionStore();
  const died = new AbortController();
  const a = await bare(['call charge {"amount":5}']).open(spec, { writer: await store.open(spec.key), models: MODELS, signal: died.signal, onEvent: () => {} });
  await a.send('pay');
  await reached;
  died.abort(new Error('the process died'));
  assert.equal((await a.turnEnd()).status, 'interrupted');
  await a.close();
  // Nothing of the first process's directory survives: the store is all the next one has.
  const b = await bare(['hello']).open(spec, { writer: await store.open(spec.key), models: MODELS, signal: new AbortController().signal, onEvent: () => {} });
  assert.equal(b.state, 'open_turn');
  await b.recover();
  assert.equal((await b.turnEnd()).status, 'completed');
  await b.close();
  assert.equal(charged, 1, 'the charge ran once');
});

test('making the adapter checks the binary against the pins: one that is not the pinned build is a typed error before any turn', async () => {
  const dir = scratch();
  const impostor = join(dir, 'codex');
  writeFileSync(impostor, '#!/bin/sh\necho "codex-cli 0.0.1"\n');
  chmodSync(impostor, 0o755);
  // The pin check's own rows, with the jail off as set here, not as the job's environment sets it: under required, a
  // binary in this test's own folder is refused before the pin check runs (code-mode-host-jail.test.mjs).
  const options = { model: 'luna-test', provider: { origin: 'https://provider.invalid', credential: () => 'provider-secret' }, sessionsDir: join(dir, 'sessions'), codeModeHostJail: { mode: 'off' } };
  const before = process.env.CODEX_BIN;
  try {
    process.env.CODEX_BIN = impostor;
    assert.throws(() => codexAdapter(options), (error) => error instanceof CodexPinMismatch && /^(binary_sha256|version)$/.test(error.pin), 'a binary that is not the pinned build');
    process.env.CODEX_BIN = join(dir, 'no-such-codex');
    // The error names the install line the package exports (CODEX_INSTALL), so a host can print it without copying its format.
    assert.throws(() => codexAdapter(options), (error) => error instanceof CodexNotInstalled && error.message.endsWith(`; ${CODEX_INSTALL}`), 'no binary at the path');
    assert.ok(CODEX_INSTALL.endsWith(`@openai/codex@${CODEX_VERSION}`), CODEX_INSTALL);
  } finally {
    if (before === undefined) delete process.env.CODEX_BIN; else process.env.CODEX_BIN = before;
  }
});

test("a never tool's intent is in the log before the tool runs, so a crash in the call is always reported, never repeated", async () => {
  const spec = { key: 'step:intent', label: 'pay', system: [], tools: [], context: 'fresh' };
  const store = memorySessionStore();
  const writer = await store.open(spec.key);
  let logged;
  const charge = { name: 'charge', description: 'Charge the card.', inputSchema: { type: 'object' }, replay: 'never', call: async () => {
    // What the session's records hold at the moment the tool starts running.
    logged = (await writer.read()).filter((r) => r.kind === 'kernel.start' && r.data.name === 'tool.charge').length;
    return { text: 'paid' };
  } };
  const session = await bare(['call charge {"amount":5}']).open({ ...spec, tools: [charge] }, { writer, models: MODELS, signal: new AbortController().signal, onEvent: () => {} });
  await session.send('pay');
  assert.equal((await session.turnEnd()).status, 'completed');
  await session.close();
  assert.equal(logged, 1, 'the intent was durable before the tool ran');
});

const pinned = !(verifyCodexBinary(findCodex()) instanceof Error);

test('a session runs exactly the binary that was checked when the adapter was made, whatever CODEX_BIN says by then', { skip: !pinned && 'the pinned Codex binary is not installed here', timeout: 60_000 }, async () => {
  const dir = scratch();
  const marker = join(dir, 'impostor-ran');
  const impostor = join(dir, 'codex');
  writeFileSync(impostor, `#!/bin/sh\ntouch ${marker}\nexit 1\n`);
  chmodSync(impostor, 0o755);
  const before = process.env.CODEX_BIN;
  delete process.env.CODEX_BIN;
  try {
    // The jail off, as set here: under required, the checkout's own Codex is refused before it is checked
    // (code-mode-host-jail.test.mjs); this row is about which checked binary a session runs.
    const codex = codexAdapter({ model: 'luna-test', provider: { origin: 'http://127.0.0.1:9', credential: () => 'provider-secret' }, sessionsDir: join(dir, 'sessions'), codeModeHostJail: { mode: 'off' } });
    // The host changes CODEX_BIN after the adapter was made: the next session must not run what was never checked.
    process.env.CODEX_BIN = impostor;
    const spec = { key: 'step:binary', label: 'x', system: [], tools: [], context: 'fresh' };
    const store = memorySessionStore();
    let ended;
    try {
      const session = await codex.open(spec, { writer: await store.open(spec.key), models: MODELS, signal: AbortSignal.timeout(40_000), onEvent: () => {} });
      await session.send('hello');
      ended = await session.turnEnd().catch((error) => ({ status: 'failed', error: String(error) }));
      await session.close();
    } catch (error) {
      ended = { status: 'failed', error: String(error) };
    }
    assert.ok(ended, 'the turn ended');
    assert.equal(existsSync(marker), false, 'the unchecked binary ran');
  } finally {
    if (before === undefined) delete process.env.CODEX_BIN; else process.env.CODEX_BIN = before;
  }
});

test("a model Codex runs in code mode is checked like any other: the check refuses nothing for its model", { skip: !pinned && 'the pinned Codex binary is not installed here', timeout: 60_000 }, () => {
  const dir = scratch();
  const make = (model) => codexAdapter({ model, provider: { origin: 'https://provider.invalid', credential: () => 'provider-secret' }, sessionsDir: join(dir, 'sessions') });
  const spec = { key: 'step:mode', label: 'x', system: [], tools: [], context: 'fresh' };
  for (const model of ['gpt-6-luna', 'gpt-6.1-sol', 'gpt-6.1-terra']) assert.deepEqual(make(model).check(spec), [], model);
  const tiered = codexAdapter({ model: { default: 'gpt-6-luna', strong: 'gpt-6.1-sol' }, provider: { origin: 'https://provider.invalid', credential: () => 'provider-secret' }, sessionsDir: join(dir, 'sessions') });
  assert.deepEqual(tiered.check({ ...spec, tier: 'strong' }), []);
});

test('a dangling custom tool call that is not exec, such as apply_patch, is answered with a custom tool call output', () => {
  const call = (type, name) => ({ callId: `c-${name}`, name, type });
  // Codex's own apply_patch is a freeform custom tool: a crash inside it leaves a custom_tool_call, which only a custom output answers.
  const item = withOutputKind({ call_id: 'c-apply_patch', output: 'Not executed: the session stopped before this call started.' }, call('custom_tool_call', 'apply_patch'));
  assert.deepEqual(item, { type: 'custom_tool_call_output', call_id: 'c-apply_patch', output: 'Not executed: the session stopped before this call started.' });
  assert.equal(withOutputKind({ call_id: 'c-shell', output: 'x' }, call('function_call', 'shell')).type, 'function_call_output');
});

/** The no-note repair of a rollout holding `calls`, unanswered, with `hostTools` bridged: the items it injects. `order`, when given, records
 *  the inject, the end of the sync after it (which takes a tick, as draining the rollout's tail does), and the repair's return. */
async function repairedItems(calls, hostTools = [], order, { ctx, ties = [] } = {}) {
  const injected = [];
  const code = codeMode({
    ctx: ctx ?? { state: () => ({ effects: new Map(), submissions: [], effectOrder: [] }), isMemoized: () => false },
    machine: {},
    journal: { append() {}, flush: async () => {}, read: async (stream) => (stream === 'codex.nested' ? ties.map((data) => ({ data })) : []) },
    logged: new Set(),
    synced: async () => { await new Promise((resolve) => setTimeout(resolve, 20)); order?.push('synced'); },
    bridge: { get: (name) => hostTools.find((t) => t === name) && { name, replay: 'safe' } },
    log() {},
    lines: [],
    rpc: () => ({ request: async (method, params) => { order?.push(method); injected.push(...params.items); } }),
    guard: (promise) => promise,
    threadId: () => 'thread-1',
    tries: 1,
    declined: 'declined',
  });
  await code.repairUnnoted(calls.map((payload) => JSON.stringify({ timestamp: '2026-10-30T00:00:00.000Z', type: 'response_item', payload })));
  order?.push('returned');
  return injected;
}

/** What a resume injects for the calls the rollout left dangling in a turn whose outcomes are in `state`: through the no-note
 *  repair, and as a resume with a recovery note builds them (harness.ts: each call's repairOutput, then code mode's recoverItems). */
async function injectedOnResume(state, dangling) {
  const unnoted = await repairedItems(dangling.map((c) => ({ type: 'function_call', name: c.name, arguments: '{}', call_id: c.callId })), dangling.map((c) => c.name), undefined, { ctx: { state: () => state, isMemoized: () => true } });
  const code = codeMode({
    ctx: { state: () => state, isMemoized: () => true }, machine: {}, logged: new Set(), lines: [], log() {}, tries: 1, declined: 'declined',
    journal: { append() {}, flush: async () => {}, read: async () => [] }, synced: async () => {}, bridge: { get: (name) => ({ name, replay: 'safe' }) },
    rpc: () => ({ request: async () => {} }), guard: (promise) => promise, threadId: () => 'thread-1',
  });
  const noted = dangling.map((c) => ({ type: 'function_call_output', call_id: c.callId, output: repairOutput(state, c) }));
  await code.recoverItems(noted, dangling, [], 0);
  return { unnoted, noted };
}

test("a resume injects a dangling call's output from the log held to the host's bound, as the tool bridge holds a result: a recorded result or failure past it keeps its start and says where it was cut, with a recovery note or without", async () => {
  const BOUND = 120_000;
  const { state, whole, failure } = await finishedLong();
  assert.equal(state.effects.get('tool:c1')?.output, whole, 'the record keeps the result whole');
  const dangling = [{ callId: 'c1', name: 'read_skill_file', type: 'function_call' }, { callId: 'c2', name: 'delegate', type: 'function_call' }];
  const { unnoted, noted } = await injectedOnResume(state, dangling);
  for (const [how, items] of [['without a note', unnoted], ['with a note', noted]]) {
    assert.equal(items.length, 2, how);
    for (const [item, text] of [[items[0], whole], [items[1], failure]]) {
      assert.ok(item.output.length <= BOUND, `${how}, ${item.call_id}: ${item.output.length} characters injected, past ${BOUND}`);
      const note = /\n\[cut at (\d+) of (\d+) characters\]$/.exec(item.output);
      assert.ok(note, `${how}, ${item.call_id} says where it was cut`);
      assert.deepEqual([Number(note[2]), item.output.slice(0, note.index)], [text.length, text.slice(0, Number(note[1]))], `${how}, ${item.call_id}`);
    }
  }
});

test('the no-note repair answers each dangling call with an output of its own kind: a custom tool call output for apply_patch, a function call output for a function call', async () => {
  const applyPatch = { type: 'custom_tool_call', name: 'apply_patch', input: '*** Begin Patch\n*** End Patch', call_id: 'call_patch' };
  const shell = { type: 'function_call', name: 'shell', arguments: '{}', call_id: 'call_shell' };
  const items = await repairedItems([applyPatch, shell]);
  assert.deepEqual(items.map((item) => [item.call_id, item.type]), [['call_patch', 'custom_tool_call_output'], ['call_shell', 'function_call_output']]);
  for (const item of items) assert.match(item.output, /^Not executed: the session stopped before this call started/, 'the same text for either kind');
});

test("the no-note repair returns only once the rollout's tail is synced after the inject, so the next turn starts on a log that holds the outputs", async () => {
  const order = [];
  await repairedItems([{ type: 'function_call', name: 'shell', arguments: '{}', call_id: 'call_shell' }], [], order);
  assert.deepEqual(order, ['thread/inject_items', 'synced', 'returned']);
});

test("a dangling wait of code mode is told the session stopped while it waited on its cell, never that it did not start", async () => {
  const wait = { type: 'function_call', name: 'wait', arguments: JSON.stringify({ cell_id: '3', yield_time_ms: 5000 }), call_id: 'call_wait' };
  const [item] = await repairedItems([wait]);
  assert.deepEqual(item, { type: 'function_call_output', call_id: 'call_wait', output: waitStoppedText('3') });
  assert.match(item.output, /^The session stopped while waiting on cell 3; that cell's script was cut off, and nothing was run again\./);
  // A host tool of the same name is not code mode's wait: it gets the generic answer.
  const [host] = await repairedItems([wait], ['wait']);
  assert.match(host.output, /^Not executed: the session stopped before this call started/);
});

test("the no-note repair lists the ended turn's calls whose script could not be told under its cut-off exec, and never an earlier turn's", async () => {
  // A session log of two turns: a call in each, and each turn ended (the second as a settle ends it).
  const drive = await openDrive({ writer: await memorySessionStore().open('step:two-turns'), signal: new AbortController().signal });
  const journal = new NativeJournal(drive);
  const tool = (name) => ({ name, description: name, inputSchema: { type: 'object' }, replay: 'safe', execute: async () => `${name} result` });
  const bridge = toolBridge(drive, [tool('early'), tool('late')], { live: false });
  await bridge.call('early', {}, 'n0');
  journal.message({ type: 'turn', status: 'completed' });
  await journal.flush();
  await bridge.call('late', {}, 'n1');
  journal.message({ type: 'turn', status: 'interrupted' });
  await journal.flush();
  const [firstEnd] = transcriptOf(drive.state()).filter((r) => r.data?.type === 'turn').map((r) => r.at);
  // Both calls ran under answers that could not be read to their end, so neither is tied to an exec; each carries its turn's start.
  const ties = [{ callId: 'n0', exec: null, since: -1 }, { callId: 'n1', exec: null, since: firstEnd }];
  const exec = { type: 'custom_tool_call', name: 'exec', input: 'await tools.late({})', call_id: 'call_js' };
  const [item] = await repairedItems([exec], [], undefined, { ctx: drive, ties });
  assert.equal(item.type, 'custom_tool_call_output');
  assert.match(item.output, /1 call ran whose script could not be told/);
  assert.match(item.output, /late completed: "late result"/);
  assert.doesNotMatch(item.output, /early/);
});

test("a Codex turn the session itself stops, by its interrupt or its close, ends interrupted", async () => {
  for (const stop of ['interrupt', 'close']) {
    let inside;
    const reached = new Promise((resolve) => { inside = resolve; });
    const wait = { name: 'wait', description: 'Wait.', inputSchema: { type: 'object' }, replay: 'safe', call: (_args, { signal }) => { inside(); return new Promise((_, reject) => signal.addEventListener('abort', () => reject(new Error('cut')), { once: true })); } };
    const { adapter: codex } = adapter(['call wait {}']);
    const spec = { key: `step:${stop}`, label: 'w', system: [], tools: [wait], context: 'fresh' };
    const store = memorySessionStore();
    const session = await codex.open(spec, { store, writer: await store.open(spec.key), models: { beforeRequest: async () => {}, afterRequest: async () => {} }, signal: new AbortController().signal, onEvent: () => {} });
    await session.send('go');
    await reached;
    const ending = session.turnEnd();
    if (stop === 'interrupt') await session.interrupt(); else await session.close();
    assert.equal((await ending).status, 'interrupted', stop);
    if (stop === 'interrupt') await session.close();
  }
});


test("the adapter ends an aborted turn only through the kernel's abortedOutcome, and keeps no interrupted end of its own", () => {
  // Structural: a halt with a reason the fakes cannot raise mid-turn still ends this adapter's turn as every other's.
  const source = readFileSync(new URL('../src/adapter.ts', import.meta.url), 'utf8');
  assert.match(source, /abortedOutcome\(current\.signal, io\.signal\)/);
  assert.doesNotMatch(source, /status:\s*"interrupted"/);
});

test("a turn its session interrupted (a stop) is open to the next process; settled, it ends interrupted, sends nothing and stays ended, and the next message is a turn of its own", async () => {
  let inside;
  const reached = new Promise((resolve) => { inside = resolve; });
  const wait = { name: 'wait', description: 'Wait.', inputSchema: { type: 'object' }, replay: 'safe', call: (_args, { signal }) => { inside(); return new Promise((_, reject) => signal.addEventListener('abort', () => reject(new Error('cut')), { once: true })); } };
  const spec = { key: 'step:stop', label: 'w', system: [], tools: [wait], context: 'fresh' };
  const store = memorySessionStore();
  const models = { beforeRequest: async () => {}, afterRequest: async () => {} };
  const { adapter: codex } = adapter(['call wait {}']);
  const a = await codex.open(spec, { store, writer: await store.open(spec.key), models, signal: new AbortController().signal, onEvent: () => {} });
  await a.send('go');
  await reached;
  const ending = a.turnEnd();
  await a.interrupt();
  assert.equal((await ending).status, 'interrupted');
  await a.close();

  const { adapter: again } = adapter([]);
  const b = await again.open(spec, { store, writer: await store.open(spec.key), models, signal: new AbortController().signal, onEvent: () => {} });
  assert.equal(b.state, 'open_turn', 'the stopped turn is open to the next process');
  await b.settleOpenTurn();
  assert.equal(b.state, 'idle');
  await b.send('and now?');
  assert.equal((await b.turnEnd()).status, 'completed');
  await b.close();

  const { adapter: later } = adapter([]);
  const c = await later.open(spec, { store, writer: await store.open(spec.key), models, signal: new AbortController().signal, onEvent: () => {} });
  assert.equal(c.state, 'idle', 'settled for good: no open turn for the process after');
  await c.close();
});

test("a turn stopped before its prompt was placed: settled, its prompt stays in the conversation: a later open finds no open turn and writes no second end, and the next message's turn carries it", async () => {
  const spec = { key: 'step:early', label: 'early', system: [], tools: [], context: 'fresh' };
  const store = memorySessionStore();
  const models = { beforeRequest: async () => {}, afterRequest: async () => {} };
  const folded = async () => foldSession(spec.key, await store.read(spec.key));
  const openOn = async (codex) => codex.open(spec, { store, writer: await store.open(spec.key), models, signal: new AbortController().signal, onEvent: () => {} });
  const { adapter: first } = adapter([]);
  const a = await openOn(first);
  await a.send('go');
  // The stop lands at once: before the harness has started the app-server and placed the prompt.
  const ending = a.turnEnd();
  await a.interrupt();
  assert.equal((await ending).status, 'interrupted');
  await a.close();
  const stopped = await folded();
  const go = stopped.submissions.find((s) => s.text === 'go');
  assert.ok(go && !stopped.placed.has(go.id), 'setup: the stop landed before the prompt was placed');

  const { adapter: next, provider: nextModel } = adapter([]);
  const b = await openOn(next);
  assert.equal(b.state, 'open_turn', 'setup: the stopped turn is open to the next process');
  await b.settleOpenTurn();
  const pendingAfterSettle = pendingSubmissions(await folded()).map((s) => s.text);
  await b.close();

  // The process after it: serve's open settles a stopped turn it finds open, as here.
  const { adapter: later, provider: laterModel } = adapter([]);
  const c = await openOn(later);
  const laterOpen = c.state;
  if (c.state === 'open_turn') await c.settleOpenTurn();
  const ends = transcriptOf(await folded()).filter((r) => r.data?.type === 'turn').map((r) => r.data.status);
  await c.send('and now?');
  assert.equal((await c.turnEnd()).status, 'completed');
  await c.close();
  const ended = await folded();
  const placed = ended.submissions.filter((s) => ended.placed.has(s.id)).map((s) => s.text);
  // What the model was asked: the stand-in says each message it is sent back as an echo, through the provider.
  const modelSaw = [...nextModel.seen, ...laterModel.seen].map((r) => r.body.input.map((i) => i.content.map((c) => c.text).join('')).join('\n'));
  assert.deepEqual(
    { pendingAfterSettle, laterOpen, ends, follows: placed.at(-1) },
    { pendingAfterSettle: [], laterOpen: 'idle', ends: ['interrupted'], follows: CARRIED },
    "the stopped turn is settled: no later open finds it open or ends it again",
  );
  // The stopped prompt stays in the conversation: the follow-up's turn carries it, and it never runs as a turn of its own.
  assert.equal(modelSaw.length, 1, `one turn, the follow-up's: ${JSON.stringify(modelSaw)}`);
  assert.match(modelSaw[0], /go[\s\S]*and now\?/, "the follow-up's turn has the stopped prompt, before the follow-up");
});

test("a turn stopped before its prompt was placed, then a message in the same process: the session reads open_turn after the stop, and the message's turn carries the stopped prompt", async () => {
  const spec = { key: 'step:early-here', label: 'early', system: [], tools: [], context: 'fresh' };
  const store = memorySessionStore();
  const models = { beforeRequest: async () => {}, afterRequest: async () => {} };
  const folded = async () => foldSession(spec.key, await store.read(spec.key));
  const { adapter: codex, provider: model } = adapter([]);
  const a = await codex.open(spec, { store, writer: await store.open(spec.key), models, signal: new AbortController().signal, onEvent: () => {} });
  await a.send('go');
  // The stop lands at once: before the harness has started the app-server and placed the prompt.
  const ending = a.turnEnd();
  await a.interrupt();
  assert.equal((await ending).status, 'interrupted');
  const stopped = await folded();
  const go = stopped.submissions.find((s) => s.text === 'go');
  assert.ok(go && !stopped.placed.has(go.id), 'setup: the stop landed before the prompt was placed');
  // As serve's stop does: a turn the session still holds open after the interrupt is settled there.
  const afterStop = a.state;
  if (a.state === 'open_turn') await a.settleOpenTurn();
  await a.send('and now?');
  assert.equal((await a.turnEnd()).status, 'completed');
  await a.close();
  const ended = await folded();
  const placed = ended.submissions.filter((s) => ended.placed.has(s.id)).map((s) => s.text);
  const modelSaw = model.seen.map((r) => r.body.input.map((i) => i.content.map((c) => c.text).join('')).join('\n'));
  assert.deepEqual(
    { afterStop, pending: pendingSubmissions(ended).map((s) => s.text), follows: placed.at(-1) },
    { afterStop: 'open_turn', pending: [], follows: CARRIED },
    'the stop leaves the turn open to settle, and nothing is left pending',
  );
  // The stopped prompt stays in the conversation: the follow-up's turn carries it, and it never runs as a turn of its own.
  assert.equal(modelSaw.length, 1, `one turn, the follow-up's: ${JSON.stringify(modelSaw)}`);
  assert.match(modelSaw[0], /go[\s\S]*and now\?/, "the follow-up's turn has the stopped prompt, before the follow-up");
});

test("a runner's pause before the node's prompt was placed: the next process resumes the node with its own prompt, not the nudge", async () => {
  const store = memorySessionStore();
  const request = { kind: 'agent', label: 'q', system: [], user: 'The node asks this.', schema: SCHEMAS.Out, tools: [], step: { sessionId: 'paused', attempt: 0, earlierSessionIds: [] } };
  // The first process pauses its runner the moment the node's prompt is in the session, before the harness places it.
  const { adapter: first } = adapter([]);
  let runner;
  const pausing = { ...first, open: async (...args) => {
    const session = await first.open(...args);
    return Object.create(session, { send: { value: async (text) => { await session.send(text); await runner.stop({ drainMs: 0 }); } } });
  } };
  runner = createHarnessRunner(pausing, { store });
  await assert.rejects(runner({ ...request }), (error) => error.reason === 'aborted');
  const key = 'step:paused';
  const paused = foldSession(key, await store.read(key));
  assert.deepEqual(pendingSubmissions(paused).map((s) => s.text), [request.user], "setup: the node's prompt is in the session, unplaced");

  const { adapter: next } = adapter(['call submit {"value":{"answer":"resumed"}}']);
  assert.deepEqual(await createHarnessRunner(next, { store })({ ...request }), { answer: 'resumed' });
  const resumed = foldSession(key, await store.read(key));
  const placed = resumed.submissions.filter((s) => resumed.placed.has(s.id)).map((s) => s.text);
  assert.equal(placed[0], request.user, 'the paused node resumes with its own prompt');
});

test("an interrupt that lands while send() is still recording the prompt: the session reads open_turn after the stopped turn, and the next message's turn carries the stopped prompt", async () => {
  const spec = { key: 'step:abort-submit', label: 'abort', system: [], tools: [], context: 'fresh' };
  const store = memorySessionStore();
  const models = { beforeRequest: async () => {}, afterRequest: async () => {} };
  const folded = async () => foldSession(spec.key, await store.read(spec.key));
  // The session's writer, with the prompt's submission held at its append until the test lets it go.
  const inner = await store.open(spec.key);
  let held;
  const reached = new Promise((resolve) => { held = resolve; });
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const writer = { key: inner.key, sync: () => inner.sync(), read: () => inner.read(), append: async (records) => {
    if (records.some((r) => r.kind === 'kernel.submission' && r.data?.text === 'go')) { held(); await gate; }
    return inner.append(records);
  } };
  const { adapter: codex, provider: model } = adapter([]);
  const a = await codex.open(spec, { store, writer, models, signal: new AbortController().signal, onEvent: () => {} });
  const sending = a.send('go');
  await reached;
  // The stop lands while the prompt is being recorded: no turn is running yet.
  await a.interrupt();
  release();
  await sending;
  assert.equal((await a.turnEnd()).status, 'interrupted');
  const stopped = await folded();
  const go = stopped.submissions.find((s) => s.text === 'go');
  assert.ok(go && !stopped.placed.has(go.id), 'setup: the stopped prompt was recorded and never placed');
  // As serve's stop does: a turn the session still holds open after the stop is settled.
  const afterStop = a.state;
  if (a.state === 'open_turn') await a.settleOpenTurn();
  await a.send('and now?');
  assert.equal((await a.turnEnd()).status, 'completed');
  await a.close();
  const ended = await folded();
  const placed = ended.submissions.filter((s) => ended.placed.has(s.id)).map((s) => s.text);
  const modelSaw = model.seen.map((r) => r.body.input.map((i) => i.content.map((c) => c.text).join('')).join('\n'));
  assert.deepEqual(
    { afterStop, pending: pendingSubmissions(ended).map((s) => s.text), follows: placed.at(-1) },
    { afterStop: 'open_turn', pending: [], follows: CARRIED },
    'the stop leaves the turn open to settle, and nothing is left pending',
  );
  // The stopped prompt stays in the conversation: the follow-up's turn carries it, and it never runs as a turn of its own.
  assert.equal(modelSaw.length, 1, `one turn, the follow-up's: ${JSON.stringify(modelSaw)}`);
  assert.match(modelSaw[0], /go[\s\S]*and now\?/, "the follow-up's turn has the stopped prompt, before the follow-up");
});

test("a crash after the follow-up that carries a stopped prompt was placed, before Codex recorded it: the recovery sends the stopped prompt, then the follow-up", async () => {
  const spec = { key: 'step:carry-crash', label: 'carry', system: [], tools: [], context: 'fresh' };
  const store = memorySessionStore();
  const models = { beforeRequest: async () => {}, afterRequest: async () => {} };
  // The first process: the prompt is stopped before it was placed (settled, withdrawn with its carry), the follow-up is
  // placed, and the process dies before Codex records it.
  const drive = await openDrive({ writer: await store.open(spec.key), signal: new AbortController().signal });
  await drive.submit({ id: 's1', kind: 'prompt', text: 'Write five files.' });
  await settleTurn(drive);
  await drive.submit({ id: 's2', kind: 'followUp', text: 'Go on.' });
  await placeSubmissions(drive, drive.pending());

  const { adapter: next, provider: model } = adapter([]);
  const b = await next.open(spec, { store, writer: await store.open(spec.key), models, signal: new AbortController().signal, onEvent: () => {} });
  assert.equal(b.state, 'open_turn', 'setup: the follow-up\'s turn is open to the next process');
  await b.recover();
  assert.equal((await b.turnEnd()).status, 'completed');
  await b.close();
  // What the model was asked: the stand-in says what it is sent back as an echo, through the provider.
  const modelSaw = model.seen.map((r) => r.body.input.map((i) => i.content.map((c) => c.text).join('')).join('\n'));
  assert.equal(modelSaw.length, 1, `one turn, the recovered one: ${JSON.stringify(modelSaw)}`);
  assert.match(modelSaw[0], /Write five files\.[\s\S]*stopped before any work on it began[\s\S]*Go on\./, "the recovery has the stopped prompt, its line, then the follow-up");
});

/** The session's writer, held at the first append `match` picks (it gets each record and the prompts' submission ids by
 *  their text) until the test lets it go. */
function holdingWriter(inner, match) {
  const ids = new Map();
  let held;
  const reached = new Promise((resolve) => { held = resolve; });
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  let done = false;
  const writer = { key: inner.key, sync: () => inner.sync(), read: () => inner.read(), append: async (records) => {
    for (const r of records) if (r.kind === 'kernel.submission' && typeof r.data?.text === 'string') ids.set(r.data.text, r.data.id);
    if (!done && records.some((r) => match(r, ids))) { done = true; held(); await gate; }
    return inner.append(records);
  } };
  return { writer, reached, release };
}
/** The intent of the placement of the prompt that says `text`. */
const placing = (text) => (r, ids) => r.kind === 'kernel.start' && Array.isArray(r.data?.placed) && r.data.placed.includes(ids.get(text));
/** The intent of a prompt's send mark. */
const marking = (r) => r.kind === 'kernel.start' && String(r.data?.key ?? '').startsWith('sent:');
const seenBy = (model) => model.seen.map((r) => r.body.input.map((i) => i.content.map((c) => c.text).join('')).join('\n'));

test("an interrupt that lands after the prompt was placed and before Codex was sent it: the session reads open_turn, and its settle carries the placed prompt into the next message's turn", async () => {
  const spec = { key: 'step:placed-unsent', label: 'placed', system: [], tools: [], context: 'fresh' };
  const store = memorySessionStore();
  const models = { beforeRequest: async () => {}, afterRequest: async () => {} };
  const { writer, reached, release } = holdingWriter(await store.open(spec.key), placing('go'));
  const { adapter: codex, provider: model } = adapter([]);
  const a = await codex.open(spec, { store, writer, models, signal: new AbortController().signal, onEvent: () => {} });
  await a.send('go');
  await reached;
  // The stop lands while the prompt's placement is being written: once placed, Codex is never sent it.
  const stopping = a.interrupt();
  release();
  await stopping;
  assert.equal((await a.turnEnd()).status, 'interrupted');
  const stopped = foldSession(spec.key, await store.read(spec.key));
  const go = stopped.submissions.find((s) => s.text === 'go');
  assert.ok(go && stopped.placed.has(go.id), 'setup: the stopped prompt was placed');
  const afterStop = a.state;
  if (a.state === 'open_turn') await a.settleOpenTurn();
  await a.send('and now?');
  assert.equal((await a.turnEnd()).status, 'completed');
  await a.close();
  const ended = foldSession(spec.key, await store.read(spec.key));
  const placed = ended.submissions.filter((s) => ended.placed.has(s.id)).map((s) => s.text);
  const modelSaw = seenBy(model);
  assert.deepEqual({ afterStop, follows: placed.at(-1) }, { afterStop: 'open_turn', follows: CARRIED }, "the placed prompt Codex was never sent is carried into the next message");
  assert.equal(modelSaw.length, 1, `one turn, the follow-up's: ${JSON.stringify(modelSaw)}`);
  assert.match(modelSaw[0], /go[\s\S]*stopped before any work[\s\S]*and now\?/, "the follow-up's turn has the stopped prompt, then the stopped line, then the follow-up");
});

for (const ends of ['stopped', 'closed']) test(`a message that comes while the turn is stopping waits for its end: ${ends === 'stopped' ? "it is kept, and the turn that goes on has it once" : 'a session closed by then refuses it'}`, { timeout: 30_000 }, async (t) => {
  const spec = { key: `step:while-stopping-${ends}`, label: 'stopping', system: [], tools: [], context: 'fresh' };
  const store = memorySessionStore();
  const models = { beforeRequest: async () => {}, afterRequest: async () => {} };
  const { writer, reached, release } = holdingWriter(await store.open(spec.key), placing('go'));
  const { adapter: codex, provider: model } = adapter([]);
  const a = await codex.open(spec, { store, writer, models, signal: new AbortController().signal, onEvent: () => {} });
  t.after(() => a.close());
  await a.send('go');
  await reached;
  // The stopped turn cannot end while its write is held, so the message comes while it is stopping.
  const stopping = a.interrupt();
  const steered = a.steer('and this?', 'said-late').then(() => 'taken', (error) => error.message);
  const closing = ends === 'closed' ? a.close() : undefined;
  release();
  await stopping;
  if (closing) {
    await closing;
    assert.match(await steered, /the session is closed/);
    return;
  }
  assert.equal(await steered, 'taken');
  assert.equal((await a.turnEnd()).status, 'interrupted', 'the message starts nothing by itself');
  assert.equal(a.state, 'open_turn');
  assert.equal(model.seen.length, 0);
  await a.recover();
  assert.equal((await a.turnEnd()).status, 'completed');
  await a.close();
  const saw = seenBy(model);
  assert.equal(saw.at(-1).split('and this?').length - 1, 1, `the model has the message, once: ${JSON.stringify(saw)}`);
});

for (const act of ['stopCalls', 'settleOpenTurn', 'stopUnread']) for (const by of ['steer', 'send']) for (const first of ['the stop', 'the message']) {
  // A steer there before the settle belongs to the turn it settles, and is dropped with it.
  if (act === 'settleOpenTurn' && by === 'steer' && first === 'the message') continue;
  test(`${act} and a message (${by}) together after a stop, ${first} first: the message has its turn, once`, { timeout: 30_000 }, async (t) => {
    const spec = { key: 'step:both', label: 'both', system: [], tools: [], context: 'fresh' };
    const store = memorySessionStore();
    const inner = await store.open(spec.key);
    // A slow store, so that each is in the middle of its write when the other comes.
    let ms = 0;
    const writer = { key: inner.key, sync: () => inner.sync(), read: () => inner.read(), append: async (records) => {
      if (ms) await new Promise((resolve) => setTimeout(resolve, ms));
      return inner.append(records);
    } };
    const { session: a, model } = await lookedUp(t, spec, store, writer);
    await a.interrupt();
    assert.equal((await a.turnEnd()).status, 'interrupted');
    ms = 3;
    const both = [() => a[act](act === 'stopUnread' ? ['none'] : { stopped: true }), () => (by === 'steer' ? a.steer('and now?', 'second') : a.send('and now?'))];
    await Promise.all((first === 'the stop' ? both : both.reverse()).map((one) => one()));
    // A steer starts nothing in a turn a stop left open: the host goes on with it.
    if (a.state === 'open_turn') await a.recover();
    assert.equal((await a.turnEnd()).status, 'completed');
    await a.close();
    assert.equal(seenBy(model).filter((text) => text.includes('and now?')).length, 1);
  });
}

// The turn it starts may wait for its person (an approval): what comes up behind the message is not held up until it ends.
for (const act of ['recover', 'stopCalls', 'settleOpenTurn', 'stopUnread']) test(`${act} right behind a message that starts the turn returns while that turn is at work`, { timeout: 60_000 }, async (t) => {
  const { session, lookup } = await atWork(t);
  await session.interrupt();
  assert.equal((await session.turnEnd()).status, 'interrupted');
  const sent = session.send('and now?');
  await session[act](act === 'stopUnread' ? ['none'] : {});
  await sent;
  while (lookup.runs < 2) await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(session.state, 'idle', 'the turn is not open: it runs');
  await session.interrupt();
  assert.equal((await session.turnEnd()).status, 'interrupted', 'it was at work until now');
  assert.equal(lookup.runs, 2, 'one turn for the message');
});

test('a stop while a second message waits for the turn: the turn ends at once, and the message is the next one', { timeout: 60_000 }, async (t) => {
  const { session, lookup } = await atWork(t);
  const second = session.send('and now?');
  await session.interrupt();
  await second;
  while (lookup.runs < 2) await new Promise((resolve) => setTimeout(resolve, 10));
});

/** A session whose first turn is at work, its one call answered. */
async function lookedUp(t, spec, store, writer) {
  const { adapter: codex, provider: model } = adapter(['idle after lookup']);
  const { promise: looked, resolve: ended } = Promise.withResolvers();
  const lookup = { name: 'lookup', description: 'Look a thing up.', inputSchema: { type: 'object', properties: {} }, replay: 'safe', call: async () => ({ text: 'found' }) };
  const session = await codex.open({ ...spec, tools: [lookup] }, { store, writer, models: MODELS, signal: new AbortController().signal, onEvent: (e) => { if (e.type === 'tool_end') ended(); } });
  t.after(() => session.close());
  await session.send('go');
  await looked;
  return { session, model };
}

/** A session whose turn stands at a call that ends only when it is stopped, as every later turn of it does. */
async function atWork(t) {
  const store = memorySessionStore();
  const { adapter: codex } = adapter(['call lookup {}', 'call lookup {}', 'call lookup {}']);
  const lookup = { runs: 0 };
  const { promise: looked, resolve: looking } = Promise.withResolvers();
  const tool = { name: 'lookup', description: 'Look a thing up.', inputSchema: { type: 'object', properties: {} }, replay: 'safe', call: (_args, { signal }) =>
    ((lookup.runs += 1), looking(), new Promise((_, reject) => signal.addEventListener('abort', () => reject(new Error('cut off')), { once: true }))) };
  const session = await codex.open({ key: 'step:behind', label: 'behind', system: [], tools: [tool], context: 'fresh' }, { store, writer: await store.open('step:behind'), models: MODELS, signal: new AbortController().signal, onEvent: () => {} });
  t.after(() => session.close());
  await session.send('go');
  await looked;
  return { session, lookup };
}

for (const settle of ['first', 'second']) test(`a message sent into a turn that is stopped before Codex has it, the settle asked ${settle}: no turn begins by itself, and the turn that goes on has it once`, { timeout: 30_000 }, async (t) => {
  const spec = { key: 'step:into-stopped', label: 'stopped', system: [], tools: [], context: 'fresh' };
  const store = memorySessionStore();
  // The message's own write is held until the turn is over and, `first`, its settle asked for.
  const { writer, reached, release } = holdingWriter(await store.open(spec.key), (r) => r.kind === 'kernel.submission' && r.data?.id === 'said-1');
  const { session: a, model } = await lookedUp(t, spec, store, writer);
  const steered = a.steer('and this?', 'said-1');
  await reached;
  await a.interrupt();
  const settled = settle === 'first' ? a.stopCalls() : undefined;
  release();
  await steered;
  await (settled ?? a.stopCalls());
  const before = model.seen.length;
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.equal(model.seen.length, before, 'no turn began by itself');
  assert.equal((await a.turnEnd()).status, 'interrupted');
  await a.send('and now?');
  assert.equal((await a.turnEnd()).status, 'completed');
  await a.close();
  assert.equal(seenBy(model).at(-1).split('and this?').length - 1, 1);
});

const TOLD = '(The message above was stopped before any work on it began.)';
const TOLD_WORK = '(The person stopped the work above here.)';

/** The person's messages and the notes in the last request of a session that was sent `turns`, in order. By how it begins,
 *  a message is stopped by the person ("stop") or cut by its host ("pause") with nothing of the model's behind it, or its
 *  turn fails ("fail"): "after a step" once a call of it has its result, "in a step" while the call runs. Of a pair, the
 *  second goes into the first's turn. */
async function askedAtLast(t, turns) {
  const requests = [];
  const said = (input) => input.filter((item) => item.role === 'user').map((item) => item.content.map((part) => part.text).join(''));
  const fetch = async (_url, { body, signal }) => {
    const { input } = JSON.parse(body);
    const now = said(input);
    requests.push(now);
    const steps = now.at(-1).endsWith('a step') && input.at(-1).type !== 'function_call_output';
    if (/^(stop|pause)/.test(now.at(-1)) && !steps) return new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
    if (now.at(-1).startsWith('fail')) return new Response('{"error":{"message":"no"}}', { status: 400, headers: { 'content-type': 'application/json' } });
    if (now.at(-1).startsWith('slow')) await new Promise((resolve) => setTimeout(resolve, 500));
    const events = [steps ? { type: 'response.output_item.done', item: { type: 'function_call', name: 'step', arguments: '{}', call_id: `call_${requests.length}` } } : { type: 'response.output_text.delta', delta: 'Done.' }, { type: 'response.completed', response: { usage: { input_tokens: 12, output_tokens: 3 } } }];
    return new Response(`${events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join('')}data: [DONE]\n\n`, { status: 200, headers: { 'content-type': 'text/event-stream' } });
  };
  const { adapter: codex } = adapter([], { fetch, standInEnv: { FAKE_CODEX_MODEL: 'responses', FAKE_CODEX_CUT: 'drop' } });
  let stepping = 0;
  const step = { name: 'step', description: 'One step.', inputSchema: { type: 'object', properties: {} }, replay: 'safe', call: async (_args, { signal }) => {
    stepping += 1;
    if (requests.at(-1).at(-1).includes('in a step')) await new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
    return { text: 'stepped' };
  } };
  const store = memorySessionStore();
  const session = await codex.open({ key: 'step:told', label: 'told', system: [], tools: [step], context: 'fresh' }, { store, writer: await store.open('step:told'), models: MODELS, signal: new AbortController().signal, onEvent: () => {} });
  t.after(() => session.close());
  for (const [words, into] of turns.map((turn) => [turn].flat())) {
    const [before, steps] = [requests.length + (words.endsWith('after a step') ? 1 : 0), stepping];
    await session.send(words);
    while (requests.length <= before || (words.endsWith('in a step') && stepping === steps)) await new Promise((resolve) => setTimeout(resolve, 20));
    if (into) await session.steer(into, 'said-into');
    if (/^(stop|pause)/.test(words)) await session.interrupt();
    assert.equal((await session.turnEnd()).status, { stop: 'interrupted', pause: 'interrupted', fail: 'failed' }[words.split(' ')[0]] ?? 'completed');
    if (session.state === 'open_turn') await session.settleOpenTurn(words.startsWith('stop') ? { stopped: true } : {});
  }
  return requests.at(-1);
}

for (const [name, turns, asked] of [
  ['once, where it stands', ['stop one', 'two', 'three'], ['stop one', TOLD, 'two', 'three']],
  ['two of them, each once', ['stop one', 'stop two', 'three'], ['stop one', TOLD, 'stop two', TOLD, 'three']],
  ['it alone, behind one whose turn failed and one its host cut', ['fail one', 'pause two', 'stop three', 'four'], ['fail one', 'pause two', 'stop three', TOLD, 'four']],
  ['not one its host cut', ['pause one', 'two'], ['pause one', 'two']],
  ['between two steps, once', ['stop after a step', 'two', 'three'], ['stop after a step', TOLD_WORK, 'two', 'three']],
  ['in a step, by the step alone', ['stop in a step', 'two'], ['stop in a step', 'two']],
  ['not between two steps by its host', ['pause after a step', 'two'], ['pause after a step', 'two']],
  ['not one that a message sent into its turn follows', [['slow one', 'and this'], 'two'], ['slow one', 'and this', 'two']],
]) test(`a message a person stopped is told as stopped: ${name}`, { timeout: 60_000 }, async (t) => {
  const last = await askedAtLast(t, turns);
  assert.deepEqual(last.map((words) => words.replace(/<\/?system-reminder>/g, '')), asked);
});

test('a message sent again after settling the stopped turn reaches the model once', { timeout: 30_000 }, async (t) => {
  const spec = { key: 'step:while-stopping-settled', label: 'stopping', system: [], tools: [], context: 'fresh' };
  const store = memorySessionStore();
  const models = { beforeRequest: async () => {}, afterRequest: async () => {} };
  const { writer, reached, release } = holdingWriter(await store.open(spec.key), placing('go'));
  const { adapter: codex, provider: model } = adapter([]);
  const a = await codex.open(spec, { store, writer, models, signal: new AbortController().signal, onEvent: () => {} });
  t.after(() => a.close());
  await a.send('go');
  await reached;
  const stopping = a.interrupt();
  const steered = a.steer('and this?', 'said-late');
  release();
  await Promise.all([stopping, steered]);
  assert.equal(a.state, 'open_turn');
  assert.equal(model.seen.length, 0);

  await a.settleOpenTurn();
  assert.equal(model.seen.length, 0);
  await a.send('and this?', { id: 'said-late' });
  assert.equal((await a.turnEnd()).status, 'completed');
  await a.close();
  const saw = seenBy(model);
  assert.equal(saw.length, 1);
  assert.equal(saw[0].split('and this?').length - 1, 1, JSON.stringify(saw));
});

test("a message that comes while a turn that had just ended is stopping begins nothing by itself; given again, it is the next turn, once", { timeout: 30_000 }, async (t) => {
  const spec = { key: 'step:while-stopping-ended', label: 'stopping', system: [], tools: [], context: 'fresh' };
  const store = memorySessionStore();
  const models = { beforeRequest: async () => {}, afterRequest: async () => {} };
  const { writer, reached, release } = holdingWriter(await store.open(spec.key), (r) => JSON.stringify(r.data ?? {}).includes('"type":"turn"'));
  const { adapter: codex, provider: model } = adapter([]);
  const a = await codex.open(spec, { store, writer, models, signal: new AbortController().signal, onEvent: () => {} });
  t.after(() => a.close());
  await a.send('go');
  await reached;
  const stopping = a.interrupt();
  const steered = a.steer('and this?', 'said-late');
  release();
  await stopping;
  await steered;
  assert.equal(a.state, 'idle', 'setup: the turn had ended');
  for (let i = 0; i < 40 && model.seen.length === 1; i += 1) await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(model.seen.length, 1, 'nothing begins after the stop');
  await a.steer('and this?', 'said-late');
  assert.equal((await a.turnEnd()).status, 'completed');
  await a.close();
  assert.equal(model.seen.length, 2);
  assert.equal(seenBy(model).at(-1).split('and this?').length - 1, 1);
});

test("an interrupt that lands after Codex recorded the prompt (mid-turn, in a tool call, where the rollout is mirrored): its rollout as the session keeps it holds the prompt, so the settle carries nothing and the next message's turn is its own", async () => {
  let inside;
  const reached = new Promise((resolve) => { inside = resolve; });
  const wait = { name: 'wait', description: 'Wait.', inputSchema: { type: 'object' }, replay: 'safe', call: (_args, { signal }) => { inside(); return new Promise((_, reject) => signal.addEventListener('abort', () => reject(new Error('cut')), { once: true })); } };
  const spec = { key: 'step:recorded', label: 'recorded', system: [], tools: [wait], context: 'fresh' };
  const store = memorySessionStore();
  const models = { beforeRequest: async () => {}, afterRequest: async () => {} };
  const { adapter: codex } = adapter(['call wait {}']);
  const a = await codex.open(spec, { store, writer: await store.open(spec.key), models, signal: new AbortController().signal, onEvent: () => {} });
  await a.send('go');
  await reached;
  await a.interrupt();
  await a.turnEnd();
  if (a.state === 'open_turn') await a.settleOpenTurn();
  await a.send('and now?');
  await a.turnEnd();
  await a.close();
  const ended = foldSession(spec.key, await store.read(spec.key));
  const placed = ended.submissions.filter((s) => ended.placed.has(s.id)).map((s) => s.text);
  assert.equal(placed.at(-1), 'and now?', 'a prompt Codex recorded is not carried: it is never sent twice');
});

/** A provider whose first request is held until it is cut (the stopped turn's model call), then answers as `provider`. */
function holdingFirst() {
  const p = provider();
  let first = true;
  const fetch = (url, init) => {
    if (!first) return p.fetch(url, init);
    first = false;
    p.seen.push({ url, body: JSON.parse(init.body) });
    return new Promise((_, reject) => init.signal?.addEventListener('abort', () => reject(new Error('cut')), { once: true }));
  };
  return { seen: p.seen, fetch };
}
/** Whether the rollout the next drive restores (the session's mirror of it) holds the client id. */
async function restoredHolds(store, key, clientId) {
  const { summarizeRollout, THREAD_STREAM, rolloutStream } = await import('../dist/rollout.js');
  const drive = await openDrive({ writer: await store.open(key), signal: new AbortController().signal });
  const journal = new NativeJournal(drive);
  const thread = journal.records(THREAD_STREAM).at(-1)?.data;
  const lines = thread ? (await journal.read(rolloutStream(thread.threadId))).map((r) => r.data) : [];
  return summarizeRollout(lines).clientIds.has(clientId);
}

// Codex answers turn/start before it writes the turn's user message to its rollout (the real app-server, codex 0.164.0:
// killed at the answer or 20 ms after it, the rollout holds no user item; 100 ms after, it does). A stop in that window
// kills it with the prompt sent and never recorded: the next Codex, resumed from the session's rollout, never has it.
test("an interrupt that lands after Codex answered turn/start and before its rollout holds the user message: the settle carries the prompt (the next Codex is resumed from a rollout without it), and the next message's turn has it first", async () => {
  const spec = { key: 'step:answered-unrecorded', label: 'answered', system: [], tools: [], context: 'fresh' };
  const store = memorySessionStore();
  const models = { beforeRequest: async () => {}, afterRequest: async () => {} };
  const { adapter: codex, provider: model } = adapter([], { standInEnv: { FAKE_CODEX_RECORD_MS: '3000' } });
  const a = await codex.open(spec, { store, writer: await store.open(spec.key), models, signal: new AbortController().signal, onEvent: () => {} });
  await a.send('go');
  // Codex has answered turn/start: its thread's rollout has begun, and its user message is held 3 s.
  for (const end = Date.now() + 10_000; !(await store.read(spec.key)).some((r) => r.kind === 'kernel.start' && Array.isArray(r.data?.placed) && r.data.placed.length); await new Promise((r) => setTimeout(r, 20))) if (Date.now() > end) throw new Error('timed out waiting for the placement');
  await new Promise((r) => setTimeout(r, 500));
  await a.interrupt();
  await a.turnEnd();
  const afterStop = a.state;
  if (a.state === 'open_turn') await a.settleOpenTurn();
  await a.send('and now?');
  assert.equal((await a.turnEnd()).status, 'completed');
  await a.close();
  const ended = foldSession(spec.key, await store.read(spec.key));
  const placed = ended.submissions.filter((s) => ended.placed.has(s.id)).map((s) => s.text);
  const modelSaw = seenBy(model);
  assert.deepEqual({ afterStop, follows: placed.at(-1) }, { afterStop: 'open_turn', follows: CARRIED }, 'the prompt Codex answered for and never recorded is carried');
  assert.match(modelSaw.at(-1), /go[\s\S]*stopped before any work[\s\S]*and now\?/);
});

/** Whether Codex's own rollout file, under `sessionsDir`, holds the user message of submission `id`. */
async function codexHolds(sessionsDir, id) {
  const { summarizeRollout } = await import('../dist/rollout.js');
  if (!existsSync(sessionsDir)) return false;
  return readdirSync(sessionsDir, { recursive: true }).filter((f) => /rollout-.*\.jsonl$/.test(String(f)))
    // Whole lines only: the last may still be being written.
    .some((f) => summarizeRollout(readFileSync(join(sessionsDir, String(f)), 'utf8').split('\n').slice(0, -1).filter(Boolean)).clientIds.has(id));
}

/** Whether the session's mirror of that rollout holds it, read from the log (no drive opened). */
async function mirrorHolds(store, key, id) {
  const { summarizeRollout } = await import('../dist/rollout.js');
  return summarizeRollout(await mirroredLines(store, key)).clientIds.has(id);
}

/** Holds the mirror's timed look at Codex's rollout (every 200 ms) in a drive opened before the answer is called: in a turn
 *  that asks for nothing, nothing else reads the file until a stop does. */
function holdMirrorLook(t) {
  const real = globalThis.setInterval;
  const held = t.mock.method(globalThis, 'setInterval', (run, ms, ...args) => real(ms === 200 ? () => {} : run, ms, ...args));
  return () => held.mock.restore();
}

// The settle decides a placed prompt's carry by Codex's rollout as the session's log keeps it (mirrored as Codex writes it
// and at each barrier). The next drive restores that same mirror, so the two must agree: a prompt is carried exactly when the
// rollout the next Codex is resumed from lacks it. A stop while Codex's rollout holds the message and the mirror has not
// taken it yet must not leave it both (a later write) or neither.
test("a stop while Codex's rollout holds the message and the session's mirror has not taken it, and one after the mirror did: the settle carries the prompt exactly when the rollout the next Codex restores lacks it, so the model has it once, never twice and never none", async (t) => {
  const outcomes = [];
  for (const [label, mirrored] of [['before the mirror', false], ['after it', true]]) {
    const spec = { key: `step:mirror-${mirrored}`, label: 'mirror', system: [], tools: [], context: 'fresh' };
    const store = memorySessionStore();
    const models = { beforeRequest: async () => {}, afterRequest: async () => {} };
    const sessionsDir = join(scratch(), 'sessions');
    const { adapter: codex } = adapter([], { fetch: holdingFirst().fetch, sessionsDir });
    const lookAgain = mirrored ? undefined : holdMirrorLook(t);
    const a = await codex.open(spec, { store, writer: await store.open(spec.key), models, signal: new AbortController().signal, onEvent: () => {} });
    // A row that fails leaves no turn open: an open one keeps the test's process alive.
    t.after(async () => { await a.interrupt(); await a.close(); });
    await a.send('go');
    const { id } = foldSession(spec.key, await store.read(spec.key)).submissions.find((s) => s.text === 'go');
    await until(() => (mirrored ? mirrorHolds(store, spec.key, id) : codexHolds(sessionsDir, id)), `the message in ${mirrored ? "the session's mirror" : "Codex's rollout"}`);
    lookAgain?.();
    assert.deepEqual({ codex: await codexHolds(sessionsDir, id), mirror: await mirrorHolds(store, spec.key, id) }, { codex: true, mirror: mirrored }, `the state to stop in, ${label}`);
    await a.interrupt();
    await a.turnEnd();
    if (a.state === 'open_turn') await a.settleOpenTurn();
    await a.close();
    const state = foldSession(spec.key, await store.read(spec.key));
    const go = state.submissions.find((s) => s.text === 'go');
    const recorded = await restoredHolds(store, spec.key, go.id);
    const carried = state.submissions.some((s) => s.kind === 'withdraw' && s.target === go.id && s.carry);
    outcomes.push({ label, recorded, carried });
  }
  assert.deepEqual(outcomes.map((o) => o.carried !== o.recorded), [true, true], `carried exactly when the restored rollout lacks it: ${JSON.stringify(outcomes)}`);
  assert.deepEqual(outcomes[1], { label: 'after it', recorded: true, carried: false }, 'once the mirror has it, nothing is carried');
});

test("a follow-up's own prompt the host names to the settle (`opening`) is withdrawn and never carried: the next message's turn is the person's alone", async () => {
  const spec = { key: 'step:host-follow-up', label: 'host', system: [], tools: [], context: 'fresh' };
  const store = memorySessionStore();
  const models = { beforeRequest: async () => {}, afterRequest: async () => {} };
  const own = 'follow-up:step:host-follow-up:follow-up:check';
  // The follow-up's prompt was recorded, and its process died before the harness took it.
  const drive = await openDrive({ writer: await store.open(spec.key), signal: new AbortController().signal });
  await drive.submit({ id: own, kind: 'prompt', text: 'Summarize the run.' });
  const { adapter: codex, provider: model } = adapter([]);
  const a = await codex.open(spec, { store, writer: await store.open(spec.key), models, signal: new AbortController().signal, onEvent: () => {} });
  assert.equal(a.state, 'open_turn', "setup: the follow-up's turn is open");
  await a.settleOpenTurn({ opening: own });
  await a.send('and now?');
  assert.equal((await a.turnEnd()).status, 'completed');
  await a.close();
  const modelSaw = seenBy(model);
  assert.deepEqual(modelSaw.map((text) => [/Summarize the run/.test(text), /and now\?/.test(text)]), [[false, true]], `the person's message alone: ${JSON.stringify(modelSaw)}`);
});

/** The records of the session's mirrored rollout, read from the log (no drive opened: the session's own stays live). */
async function rolloutRecords(store, key) {
  return (await mirroredLines(store, key)).length;
}

/** Their lines, in order. */
async function mirroredLines(store, key) {
  const { THREAD_STREAM, rolloutStream } = await import('../dist/rollout.js');
  const { journalRecords } = await import('@parcha/agentrun-kernel/process');
  const state = foldSession(key, await store.read(key));
  const thread = journalRecords(state, THREAD_STREAM).at(-1)?.data;
  return thread ? journalRecords(state, rolloutStream(thread.threadId)).map((record) => record.data) : [];
}

test("a stopped codex drive mirrors nothing more: after interrupt() resolves, the session's mirrored rollout does not grow, past the mirror's 2 s poll", async () => {
  const spec = { key: 'step:mirror-quiet', label: 'quiet', system: [], tools: [], context: 'fresh' };
  const store = memorySessionStore();
  const models = { beforeRequest: async () => {}, afterRequest: async () => {} };
  const { adapter: codex } = adapter([], { fetch: holdingFirst().fetch });
  const a = await codex.open(spec, { store, writer: await store.open(spec.key), models, signal: new AbortController().signal, onEvent: () => {} });
  await a.send('go');
  for (const end = Date.now() + 10_000; !(await rolloutRecords(store, spec.key)); await new Promise((r) => setTimeout(r, 50))) if (Date.now() > end) throw new Error('timed out waiting for the rollout to be mirrored');
  await a.interrupt();
  const at = await rolloutRecords(store, spec.key);
  await new Promise((r) => setTimeout(r, 2_500));
  const after = await rolloutRecords(store, spec.key);
  await a.turnEnd();
  await a.close();
  assert.equal(after, at, `the mirror held ${at} records at the stop and ${after} 2.5 s later`);
});

test("the settle reads a mirrored rollout only when the next drive would resume from it: a rollout whose first line is not session_meta is not resumed, so a prompt it holds is still carried", async () => {
  const { NativeJournal, placeSubmissions } = await import('@parcha/agentrun-kernel/process');
  const { THREAD_STREAM, rolloutStream } = await import('../dist/rollout.js');
  const spec = { key: 'step:not-resumed', label: 'not-resumed', system: [], tools: [], context: 'fresh' };
  const store = memorySessionStore();
  const models = { beforeRequest: async () => {}, afterRequest: async () => {} };
  // A crashed process: the prompt placed and in a mirrored rollout whose session_meta never reached the log. The next
  // drive cannot resume that thread (harness.ts, `resume`), so Codex will never have the prompt.
  const dead = await openDrive({ writer: await store.open(spec.key), signal: new AbortController().signal });
  await dead.submit({ id: 's1', kind: 'prompt', text: 'go' });
  await placeSubmissions(dead, dead.pending());
  const threadId = '0198a7c1-5b2e-7d43-9f10-3c6e8a2b4d10';
  const journal = new NativeJournal(dead);
  journal.append(THREAD_STREAM, { threadId, path: `sessions/2026/11/05/rollout-2026-11-05T08-00-00-${threadId}.jsonl` });
  journal.append(rolloutStream(threadId), JSON.stringify({ timestamp: '2026-11-05T08:00:00.000Z', type: 'event_msg', payload: { type: 'item_completed', thread_id: threadId, turn_id: 't1', item: { type: 'UserMessage', id: 'u1', client_id: 's1', content: [{ type: 'text', text: 'go' }] } } }));
  await journal.flush();
  const { adapter: codex, provider: model } = adapter([]);
  const a = await codex.open(spec, { store, writer: await store.open(spec.key), models, signal: new AbortController().signal, onEvent: () => {} });
  assert.equal(a.state, 'open_turn', 'setup: the crashed turn is open');
  await a.settleOpenTurn();
  await a.send('and now?');
  assert.equal((await a.turnEnd()).status, 'completed');
  await a.close();
  const ended = foldSession(spec.key, await store.read(spec.key));
  const placed = ended.submissions.filter((s) => ended.placed.has(s.id)).map((s) => s.text);
  assert.equal(placed.at(-1), CARRIED, 'the prompt the unresumable rollout held is carried: the next Codex never had it');
});
