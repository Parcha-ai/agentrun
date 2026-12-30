// Clients on a session's live app-server (attach.ts, docs/codex-attach.md), on the stand-in app-server with its model
// requests through the session's real proxy to a scripted provider. One session is one run: a client's turn is the
// session's own submission, any client sees every turn, and the session's booking pays for all of them.
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { foldSession, openDrive } from '@parcha/agentrun-kernel/kernel';
import { NativeJournal, transcriptOf } from '@parcha/agentrun-kernel/process';
import { memorySessionStore } from '@parcha/agentrun-kernel/testing';
import { codexAdapter, NEW_RUN } from '@parcha/agentrun-harness-codex';
import { CodexAttachHub, DRIVE_DOWN, NOT_RUNNING, THREAD_OUTPUT_MAX, THREAD_OUTPUTS_MAX, folderRead, namesOf } from '../dist/attach.js';

process.env.AGENTRUN_CODEX_STANDIN = '1';
const FAKE = fileURLToPath(new URL('./fake-app-server.mjs', import.meta.url));
const ROOT = mkdtempSync(join(tmpdir(), 'agentrun-codex-attach-'));
after(() => rmSync(ROOT, { recursive: true, force: true }));
let n = 0;

async function attachedSession(t, { graceMs = 300, script, env = {}, attach = true, answer, tools = [] } = {}) {
  const dir = mkdtempSync(join(ROOT, `t${n++}-`));
  // `script`: what each turn does in order, in place of its text (fake-app-server.mjs FAKE_CODEX_SCRIPT).
  if (script) writeFileSync(join(dir, 'script.json'), JSON.stringify(script));
  const resumes = join(dir, 'resumes');
  const booked = [];
  // `answer`: the provider's last event for a request, when it is not a completed one.
  const fetch = async () => {
    const events = [{ type: 'response.output_text.delta', delta: 'ok' }, answer?.() ?? { type: 'response.completed', response: { usage: { input_tokens: 12, output_tokens: 3 } } }];
    return new Response(`${events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join('')}data: [DONE]\n\n`, { status: 200, headers: { 'content-type': 'text/event-stream' } });
  };
  const adapter = codexAdapter({
    model: 'luna-test',
    provider: { origin: 'https://provider.invalid', credential: () => 'provider-secret' },
    price: (_model, usage) => (usage.input + usage.output) / 1e6,
    sessionsDir: join(dir, 'sessions'),
    standIn: { command: process.execPath, args: [FAKE], env: { FAKE_CODEX_MODEL: 'remote', FAKE_CODEX_RESUMES: resumes, ...(script ? { FAKE_CODEX_SCRIPT: join(dir, 'script.json') } : {}), ...(typeof env === 'function' ? env(dir) : env) } },
    fetch,
    ...(attach ? { attach: { graceMs, linkWaitMs: 20_000 } } : {}),
  });
  const spec = { key: `step:attach-${n}`, label: 'attach', system: [], tools, context: 'fresh' };
  const store = memorySessionStore();
  const models = { beforeRequest: async () => {}, afterRequest: async (usage) => void booked.push(usage.usd) };
  const events = [];
  const stop = new AbortController();
  const session = await adapter.open(spec, { writer: await store.open(spec.key), models, signal: stop.signal, onEvent: (e) => events.push(e) });
  t.after(async () => {
    await session.close();
    stop.abort();
  });
  // The session as its next runner opens it, on the same records.
  const reopen = async () => {
    const next = await adapter.open(spec, { writer: await store.open(spec.key), models, signal: new AbortController().signal, onEvent: (e) => events.push(e) });
    t.after(() => next.close());
    return next;
  };
  const folded = async () => foldSession(spec.key, await store.read(spec.key));
  const transcript = async () => transcriptOf(await folded()).map((r) => r.data);
  const resumed = () => (existsSync(resumes) ? readFileSync(resumes, 'utf8') : '').split('\n').filter(Boolean);
  // The host's door: a client's turn is the session's next message, as a console's follow-up is, and its interrupt the
  // host's stop of the turn (the turn ended in the session's records, not to be resumed).
  const door = {
    submit: (text, id) => session.send(text, { id }),
    interrupt: async () => {
      await session.interrupt();
      if (session.state === 'open_turn') await session.settleOpenTurn();
    },
  };
  return { session, folded, transcript, booked, events, door, resumed, dir, stop, reopen };
}

/** A client: what it was sent, and a request that resolves with its answer. */
function client(session, door) {
  const got = [];
  const waiting = new Map();
  let next = 0;
  const attached = session.attach({ send: (m) => (got.push(m), m.id !== undefined && waiting.get(m.id)?.(m)) }, door);
  return {
    got,
    close: () => attached.close(),
    ask: (method, params = {}) => new Promise((resolve) => {
      const id = ++next;
      waiting.set(id, resolve);
      attached.receive({ id, method, params });
    }),
  };
}

const texts = (transcript, role) => transcript.filter((d) => d.type === 'message' && d.role === role).map((d) => d.text);
const until = async (check, ms = 20_000) => {
  for (const end = Date.now() + ms; Date.now() < end; await new Promise((r) => setTimeout(r, 25))) if (await check()) return;
  assert.fail('timed out');
};

test("a client's turn is the session's own submission: placed and journaled as any turn, streamed to the client, its model request booked", { timeout: 30_000 }, async (t) => {
  const s = await attachedSession(t);
  await s.session.send('first');
  assert.equal((await s.session.turnEnd()).status, 'completed');
  const tui = client(s.session, s.door);
  const init = await tui.ask('initialize', { clientInfo: { name: 'codex-tui' } });
  assert.equal(init.result.userAgent, 'fake-app-server/0');
  const paidBefore = s.booked.length;
  /** Whether a turn runs for the clients, and whether they have the last one's end. */
  const reads = () => [s.session.turning, s.session.ending];
  const started = await tui.ask('turn/start', { threadId: 'any', clientUserMessageId: 'tui-1', input: [{ type: 'text', text: 'from the tui' }] });
  assert.equal(typeof started.result.turn.id, 'string', JSON.stringify(started));
  assert.equal((await s.session.turnEnd()).status, 'completed');
  assert.deepEqual(reads(), [false, true], 'over for the clients until the next begins');
  const folded = await s.folded();
  // One door: the client's message id is the submission's, placed before Codex's turn started.
  assert.ok(folded.submissions.some((x) => x.id === 'tui-1' && x.text === 'from the tui'));
  assert.ok(folded.placed.has('tui-1'));
  const transcript = await s.transcript();
  assert.deepEqual(texts(transcript, 'assistant'), ['echo: first', 'echo: from the tui']);
  assert.deepEqual(transcript.filter((d) => d.type === 'turn').map((d) => d.status), ['completed', 'completed']);
  assert.ok(s.events.some((e) => e.type === 'turn_end') && s.events.filter((e) => e.type === 'turn_end').length === 2);
  // Streamed live to the client, as Codex sends it.
  await until(() => tui.got.some((m) => m.method === 'turn/completed' && m.params?.turn?.id === started.result.turn.id));
  assert.ok(tui.got.some((m) => m.method === 'item/agentMessage/delta'));
  // Paid on the session's own booking, as a console's turn is.
  assert.equal(s.booked.length, paidBefore + 1);
  assert.ok(s.booked.at(-1) > 0);
  await s.session.send('again');
  assert.deepEqual(reads(), [true, false], 'the next turn runs');
  assert.equal((await s.session.turnEnd()).status, 'completed');
});

test("the runner's own text sent as a turn between turns keeps an id that says it is the runner's, the same id sent again too", { timeout: 30_000 }, async (t) => {
  const s = await attachedSession(t);
  for (const id of ['agentrun:background-ended:1@10', 'agentrun:continue', 'agentrun:continue']) {
    await s.session.send('the runner says', { id });
    assert.equal((await s.session.turnEnd()).status, 'completed');
  }
  const [first, second, again] = (await s.folded()).submissions.map((x) => x.id);
  assert.deepEqual([first, second], ['agentrun:background-ended:1@10', 'agentrun:continue']);
  assert.match(again, /^agentrun:continue:[0-9a-f-]{36}$/);
});

for (const how of ['by itself', 'its app-server lost as it starts', 'to a client that joined meanwhile']) test(`a client's message sent again as a turn of its own, ${how}: told once, under the id its client gave it`, { timeout: 30_000 }, async (t) => {
  const s = await attachedSession(t, { env: (dir) => ({ FAKE_CODEX_DIE_ON: `turn/start ${join(dir, 'died')}` }) });
  writeFileSync(join(s.dir, 'died'), '');
  const joined = async () => {
    const tui = client(s.session, s.door);
    await tui.ask('initialize', { clientInfo: { name: 'codex-tui' } });
    await tui.ask('thread/resume', { threadId: 'any' });
    return tui;
  };
  let tui = await joined();
  const told = () => tui.got.filter((m) => m.method === 'item/completed' && m.params.item.type === 'userMessage').map((m) => [m.params.item.clientId, m.params.item.content[0].text]);
  await s.session.send('one more thing', { id: 'tui-7' });
  assert.equal((await s.session.turnEnd()).status, 'completed');
  await until(() => told().length === 1);
  if (how.startsWith('to a client')) {
    tui.close();
    tui = await joined();
  } else tui.got.length = 0;
  if (how.startsWith('its app-server')) rmSync(join(s.dir, 'died'));
  await s.session.send('one more thing', { id: 'tui-7' });
  assert.equal((await s.session.turnEnd()).status, 'completed');
  assert.equal(existsSync(join(s.dir, 'died')), true);
  const [first, again] = (await s.folded()).submissions.map((x) => x.id);
  assert.equal(first, 'tui-7');
  assert.match(again, /^tui-7:[0-9a-f-]{36}$/, 'a submission of its own');
  await until(() => tui.got.some((m) => m.method === 'turn/completed' && m.params.turn.status === 'completed'));
  assert.deepEqual(told(), [['tui-7', 'one more thing']]);
  assert.equal(tui.got.some((m) => m.method === 'warning'), false);
  tui.close();
});

test("a client's message sent again whose id would read as the runner's own is still told as a person's", { timeout: 30_000 }, async (t) => {
  const s = await attachedSession(t);
  const tui = client(s.session, s.door);
  await tui.ask('initialize', { clientInfo: { name: 'codex-tui' } });
  await tui.ask('thread/resume', { threadId: 'any' });
  const ids = ['agentrun', 'recover', 'harness'];
  for (const id of ids.flatMap((one) => [one, one])) {
    await s.session.send('typed by a person', { id });
    assert.equal((await s.session.turnEnd()).status, 'completed');
  }
  const told = () => tui.got.filter((m) => m.method === 'item/completed' && m.params.item.type === 'userMessage').map((m) => m.params.item.clientId);
  await until(() => tui.got.filter((m) => m.method === 'turn/completed').length === 6);
  assert.equal(tui.got.some((m) => m.method === 'warning'), false);
  assert.deepEqual(told().filter((_, i) => i % 2 === 0), ids);
  for (const again of told().filter((_, i) => i % 2 === 1)) assert.match(again, /^[0-9a-f-]{36}$/);
  tui.close();
});

test("an attached session's first turn, a client's, reaches the model on the drive's own key; its app-server runs on the harness's one config, with the shared shell policy, which a client cannot change", { timeout: 30_000 }, async (t) => {
  const s = await attachedSession(t, { script: ['shell env'], env: { SESSION_LOOPBACK_TOKEN: 'loopback-secret' } });
  const tui = client(s.session, s.door);
  // Config writes are not the client's: refused, never sent to app-server.
  for (const method of ['config/value/write', 'config/batchWrite']) {
    const wrote = await tui.ask(method, { keyPath: 'shell_environment_policy.inherit', value: 'all', edits: [{ keyPath: 'shell_environment_policy.inherit', value: 'all' }] });
    assert.ok(wrote.error && !wrote.result, `${method}: ${JSON.stringify(wrote)}`);
  }
  const started = await tui.ask('turn/start', { clientUserMessageId: 'tui-first', input: [{ type: 'text', text: 'list the env' }] });
  assert.equal(typeof started.result?.turn?.id, 'string', JSON.stringify(started));
  assert.equal((await s.session.turnEnd()).status, 'completed');
  // The model was reached through the drive's gateway on the key app-server was given (KEY_ENV), and booked.
  assert.ok(s.booked.length >= 1 && s.booked.every((usd) => usd > 0), JSON.stringify(s.booked));
  // The one config the harness writes for every drive: core variables only for any command, less HARNESS_* (the model
  // key) and *TOKEN*. Codex's own shell is off in a run's session, so a command it asks for is declined, never run.
  const configs = readdirSync(s.dir, { recursive: true }).filter((f) => String(f).endsWith('config.toml')).map((f) => readFileSync(join(s.dir, String(f)), 'utf8'));
  assert.ok(configs.length >= 1);
  for (const config of configs) {
    const table = (name) => config.split('\n\n').find((block) => block.startsWith(`[${name}]\n`)) ?? '';
    const policy = table('shell_environment_policy');
    assert.match(policy, /^inherit = "core"$/m, config);
    assert.ok(policy.split('\n').includes('exclude = ["HARNESS_*", "*TOKEN*"]'), config);
    assert.match(config, /^env_key = "HARNESS_CODEX_GATEWAY_KEY"$/m);
    // A `*TOKEN*` variable given for the box is not set for its commands.
    assert.ok(!table('shell_environment_policy.set').includes('TOKEN'), config);
  }
  const said = JSON.stringify(await s.transcript());
  assert.match(said, /shell declined/);
  assert.ok(!said.includes('loopback-secret'));
  tui.close();
});

test('a follow-up through the session continues the same thread, and a client that attaches again sees it', { timeout: 30_000 }, async (t) => {
  const s = await attachedSession(t, { graceMs: 100 });
  await s.session.send('first');
  await s.session.turnEnd();
  const tui = client(s.session, s.door);
  const one = await tui.ask('thread/resume', { threadId: 'some-other-thread' });
  const thread = one.result.thread.id;
  tui.close();
  // The console's follow-up, with no client attached.
  await s.session.send('from the console');
  assert.equal((await s.session.turnEnd()).status, 'completed');
  const again = client(s.session, s.door);
  const two = await again.ask('thread/resume', { threadId: 'whatever' });
  assert.equal(two.result.thread.id, thread, 'the run has one thread');
  const said = two.result.thread.turns.flatMap((turn) => turn.items.map((i) => i.text ?? i.content?.[0]?.text));
  assert.deepEqual(said, ['first', 'echo: first', 'from the console', 'echo: from the console']);
  again.close();
});

test('detach and attach again keep the history: a client attaching to an idle session starts no turn, resumes the thread from the log, and holds app-server for it', { timeout: 30_000 }, async (t) => {
  const s = await attachedSession(t, { graceMs: 100 });
  await s.session.send('first');
  await s.session.turnEnd();
  const tui = client(s.session, s.door);
  await tui.ask('turn/start', { input: [{ type: 'text', text: 'second' }], clientUserMessageId: 'tui-2' });
  await s.session.turnEnd();
  tui.close();
  // Past the grace the drive lets app-server go.
  await new Promise((r) => setTimeout(r, 600));
  const turnsBefore = (await s.transcript()).filter((d) => d.type === 'turn').length;
  const resumesBefore = s.resumed().length;
  const back = client(s.session, s.door);
  const resumed = await back.ask('thread/resume', {});
  // A new app-server, rebuilt from the log (the drive's own resume, then the client's), and no turn of its own.
  assert.ok(s.resumed().length >= resumesBefore + 2, 'the woken drive resumed the thread from the log');
  assert.equal((await s.transcript()).filter((d) => d.type === 'turn').length, turnsBefore);
  const said = resumed.result.thread.turns.flatMap((turn) => turn.items.map((i) => i.text ?? i.content?.[0]?.text));
  assert.deepEqual(said, ['first', 'echo: first', 'second', 'echo: second']);
  // Held: one app-server for as long as the client stays, none started again.
  const held = s.resumed().length;
  await new Promise((r) => setTimeout(r, 1_500));
  assert.equal(s.resumed().length, held, 'no new app-server while the client is attached');
  // The held drive takes the next turn.
  const third = await back.ask('turn/start', { input: [{ type: 'text', text: 'third' }] });
  assert.ok(third.result.turn.id);
  await s.session.turnEnd();
  assert.deepEqual(texts(await s.transcript(), 'assistant'), ['echo: first', 'echo: second', 'echo: third']);
  back.close();
});

test("a client that attaches while the last turn's app-server is being let go waits for the next one, and is answered by it", { timeout: 30_000 }, async (t) => {
  const s = await attachedSession(t, { env: { FAKE_CODEX_LINGER: '1500' } });
  await s.session.send('first');
  await s.session.turnEnd();
  // No client was here, so the drive is ending: its app-server's input is closed, and it has not gone yet.
  await new Promise((resolve) => setTimeout(resolve, 300));
  const late = client(s.session, s.door);
  const answer = await late.ask('thread/resume', {});
  assert.equal(answer.error, undefined);
  assert.deepEqual(answer.result.thread.turns.flatMap((turn) => turn.items.map((i) => i.text ?? i.content?.[0]?.text)), ['first', 'echo: first']);
  late.close();
});

test('a folder is told by its name wherever it stands whole, and nothing else is', () => {
  const told = namesOf(new Map([['/tmp/home', '/workspace/.codex'], ['/data', '/workspace'], ['/data/deep', '/workspace/.codex'], ['/private/data', '/workspace']]));
  for (const [said, heard] of [
    ['/data/a.txt', '/workspace/a.txt'], ['in /data.', 'in /workspace.'], ['file:///data/a', 'file:///workspace/a'], ['/data:/tmp/home/x', '/workspace:/workspace/.codex/x'],
    ['/data/deep/x', '/workspace/.codex/x'], ['/private/data/x', '/workspace/x'],
    ['/tmp/other', '/tmp/other'], ['/tmp', '/tmp'], ['/mnt/data', '/mnt/data'], ['/database', '/database'], ['/data-old/x', '/data-old/x'], ['../data', '../data'],
  ]) assert.equal(told(said), heard, said);
  assert.deepEqual(told({ projects: { '/data': { trust_level: 'untrusted' } }, 'projects./data.trust_level': [1, '/data'] }), { projects: { '/workspace': { trust_level: 'untrusted' } }, 'projects./workspace.trust_level': [1, '/workspace'] });
  const same = { a: [1, null, { b: '/tmp/other' }] };
  assert.equal(told(same), same, 'handed back as it is');
});

test("the work folder's name is learned from the run's own thread, never from a sub-agent's", () => {
  assert.equal(folderRead({ thread: { id: 'main', cwd: '/data/run' } }, 'main'), '/data/run');
  const below = { thread: { id: 'child', cwd: '/data/run/sub' } };
  for (const answer of [below, { data: [] }, {}, null, undefined, { thread: { id: 'main' } }]) assert.equal(folderRead(answer, 'main'), undefined);
  assert.equal(namesOf(new Map([['/data/run', '/workspace']]))(below).thread.cwd, '/workspace/sub');
});

test('one run, one thread: a new or forked conversation is refused, the thread list names the run\'s thread alone, and other methods are refused', { timeout: 30_000 }, async (t) => {
  const s = await attachedSession(t);
  await s.session.send('first');
  await s.session.turnEnd();
  const tui = client(s.session, s.door);
  for (const method of ['thread/start', 'thread/fork']) assert.equal((await tui.ask(method, {})).error.message, NEW_RUN);
  const { result } = await tui.ask('thread/resume', {});
  // A TUI's `resume --last` filters on app-server's index (its own sources, its account), where the run's thread is not.
  const listed = await tui.ask('thread/list', { useStateDbOnly: true, sourceKinds: ['cli', 'vscode'], currentAccountOnly: true, limit: 1 });
  assert.deepEqual(listed.result.data.map((x) => x.id), [result.thread.id]);
  assert.equal(listed.result.nextCursor, null);
  // A list of sub-agents is empty: a TUI that finds the run's thread among its own sub-agents stops sending prompts.
  assert.deepEqual((await tui.ask('thread/list', { sourceKinds: ['subAgentThreadSpawn'] })).result.data, []);
  assert.deepEqual((await tui.ask('thread/list', { parentThreadId: result.thread.id })).result.data, []);
  assert.equal((await tui.ask('config/batchWrite', { edits: [] })).error.code, -32601);
  assert.match((await tui.ask('turn/start', { input: [{ type: 'localImage', path: '/etc/passwd' }] })).error.message, /takes text/);
  tui.close();
});

test('a client attaching to a new session, before any turn, gets the run\'s thread to resume, and its first turn is the session\'s first', { timeout: 30_000 }, async (t) => {
  const s = await attachedSession(t);
  const tui = client(s.session, s.door);
  const resumed = await tui.ask('thread/resume', {});
  assert.equal(typeof resumed.result.thread.id, 'string', JSON.stringify(resumed));
  const started = await tui.ask('turn/start', { input: [{ type: 'text', text: 'hello' }], clientUserMessageId: 'first-from-tui' });
  assert.ok(started.result.turn.id);
  assert.equal((await s.session.turnEnd()).status, 'completed');
  assert.deepEqual(texts(await s.transcript(), 'assistant'), ['echo: hello']);
  assert.deepEqual((await s.folded()).submissions.map((x) => x.id), ['first-from-tui']);
  tui.close();
});

test("a client's turn/interrupt is the session's interrupt; the client stays attached and the next drive takes its next turn", { timeout: 30_000 }, async (t) => {
  const s = await attachedSession(t);
  await s.session.send('first');
  await s.session.turnEnd();
  const tui = client(s.session, s.door);
  const busy = await tui.ask('turn/start', { input: [{ type: 'text', text: 'busy lines' }] });
  assert.ok(busy.result.turn.id);
  assert.deepEqual((await tui.ask('turn/interrupt', { threadId: 'x', turnId: busy.result.turn.id })).result, {});
  assert.equal((await s.session.turnEnd()).status, 'interrupted');
  await until(() => tui.got.some((m) => m.method === 'turn/completed' && m.params.turn.id === busy.result.turn.id));
  const heard = tui.got.find((m) => m.method === 'turn/completed' && m.params.turn.id === busy.result.turn.id).params.turn;
  assert.deepEqual([heard.status, heard.error], ['interrupted', null]);
  const next = await tui.ask('turn/start', { input: [{ type: 'text', text: 'after the stop' }] });
  assert.ok(next.result.turn.id, JSON.stringify(next));
  assert.equal((await s.session.turnEnd()).status, 'completed');
  // The next turn answers the client's message (a stopped prompt the rollout never held is carried into it, as settleOpenTurn does).
  assert.match(texts(await s.transcript(), 'assistant').at(-1), /^echo: [\s\S]*after the stop$/);
  tui.close();
});

// A halt that is no stop (the provider's content filter here) fails the turn, and the client hears it failed with the
// reason; its host's own abort is a stop, heard as interrupted.
test("a client's turn the harness halts is heard failed with its error; one the host aborts is heard interrupted", { timeout: 30_000 }, async (t) => {
  let filtered = true;
  const s = await attachedSession(t, { answer: () => (filtered ? { type: 'response.incomplete', response: { status: 'incomplete', incomplete_details: { reason: 'content_filter' }, usage: { input_tokens: 12, output_tokens: 0 } } } : undefined) });
  const tui = client(s.session, s.door);
  const ended = (id) => tui.got.find((m) => m.method === 'turn/completed' && m.params.turn.id === id)?.params.turn;
  const halted = (await tui.ask('turn/start', { input: [{ type: 'text', text: 'filtered' }] })).result.turn.id;
  const outcome = await s.session.turnEnd();
  assert.equal(outcome.status, 'failed');
  await until(() => ended(halted));
  assert.deepEqual([ended(halted).status, ended(halted).error?.message], ['failed', outcome.error]);
  filtered = false;
  const busy = (await tui.ask('turn/start', { input: [{ type: 'text', text: 'busy lines' }] })).result.turn.id;
  s.stop.abort();
  await until(() => ended(busy));
  assert.deepEqual([ended(busy).status, ended(busy).error], ['interrupted', null]);
  tui.close();
});

test("a client's turn whose app-server dies mid-turn is recovered from the log like any turn: placed once, its client relinked and told the end", { timeout: 30_000 }, async (t) => {
  const s = await attachedSession(t, { script: ['first', 'die', 'all done'] });
  await s.session.send('first');
  await s.session.turnEnd();
  const tui = client(s.session, s.door);
  const started = await tui.ask('turn/start', { input: [{ type: 'text', text: 'die' }], clientUserMessageId: 'tui-die' });
  assert.ok(started.result.turn.id);
  assert.equal((await s.session.turnEnd()).status, 'completed');
  const folded = await s.folded();
  assert.equal(folded.submissions.filter((x) => x.id === 'tui-die').length, 1);
  assert.equal(texts(await s.transcript(), 'assistant').at(-1), 'echo: all done');
  assert.ok((await s.transcript()).some((d) => d.type === 'message' && d.role === 'user' && d.synthetic === 'recovery'), 'resumed with its recovery note');
  // The recovered turn ran on the new app-server, and the client, still attached, heard it end.
  await until(() => tui.got.some((m) => m.method === 'turn/completed' && m.params?.turn?.id !== started.result.turn.id && m.params?.turn?.status === 'completed'));
  tui.close();
});

test("a client's turn whose app-server dies before answering its start is answered by the recovered turn", { timeout: 30_000 }, async (t) => {
  const s = await attachedSession(t, { env: (dir) => ({ FAKE_CODEX_DIE_ON: `turn/start ${join(dir, 'died')}` }) });
  const tui = client(s.session, s.door);
  const started = await tui.ask('turn/start', { input: [{ type: 'text', text: 'hello' }], clientUserMessageId: 'tui-lost' });
  assert.equal(typeof started.result?.turn?.id, 'string', JSON.stringify(started));
  assert.ok(existsSync(join(s.dir, 'died')), 'the first app-server died on the turn/start');
  assert.equal((await s.session.turnEnd()).status, 'completed');
  assert.equal((await s.folded()).submissions.filter((x) => x.id === 'tui-lost').length, 1);
  tui.close();
});

test("a client's id that an earlier turn took is replaced, and its turn/start is still answered", { timeout: 30_000 }, async (t) => {
  const s = await attachedSession(t);
  const tui = client(s.session, s.door);
  const one = await tui.ask('turn/start', { input: [{ type: 'text', text: 'one' }], clientUserMessageId: 'same' });
  assert.ok(one.result.turn.id);
  await s.session.turnEnd();
  const two = await tui.ask('turn/start', { input: [{ type: 'text', text: 'two' }], clientUserMessageId: 'same' });
  assert.ok(two.result?.turn?.id, JSON.stringify(two));
  assert.notEqual(two.result.turn.id, one.result.turn.id);
  await s.session.turnEnd();
  const ids = (await s.folded()).submissions.map((x) => x.id);
  assert.equal(ids.length, 2);
  assert.equal(ids[0], 'same');
  assert.notEqual(ids[1], 'same');
  tui.close();
});

test("a close with a drive held for a client returns once that drive's app-server is gone", { timeout: 30_000 }, async (t) => {
  const s = await attachedSession(t, { env: (dir) => ({ FAKE_CODEX_PID: join(dir, 'pid') }) });
  await s.session.send('first');
  await s.session.turnEnd();
  const tui = client(s.session, s.door);
  await tui.ask('thread/resume', {});
  // Held for the client past its turn: app-server is alive.
  const pid = Number(readFileSync(join(s.dir, 'pid'), 'utf8'));
  assert.ok(alive(pid));
  await s.session.close();
  assert.ok(!alive(pid), 'the held drive let its app-server go before the close returned');
  tui.close();
});

test("a client's thread/unsubscribe is its own: the session's connection stays subscribed and its next turn ends", { timeout: 30_000 }, async (t) => {
  const s = await attachedSession(t);
  await s.session.send('first');
  await s.session.turnEnd();
  const tui = client(s.session, s.door);
  const { result } = await tui.ask('thread/resume', {});
  assert.deepEqual((await tui.ask('thread/unsubscribe', { threadId: result.thread.id })).result, { status: 'unsubscribed' });
  await s.session.send('after the unsubscribe');
  assert.equal((await s.session.turnEnd()).status, 'completed');
  assert.equal(texts(await s.transcript(), 'assistant').at(-1), 'echo: after the unsubscribe');
  tui.close();
});

test("a client's stop naming a turn that already ended stops nothing; one naming the running turn stops it", { timeout: 30_000 }, async (t) => {
  const s = await attachedSession(t);
  const tui = client(s.session, s.door);
  const one = await tui.ask('turn/start', { input: [{ type: 'text', text: 'one' }] });
  await s.session.turnEnd();
  const busy = await tui.ask('turn/start', { input: [{ type: 'text', text: 'busy lines' }] });
  const late = await tui.ask('turn/interrupt', { threadId: 'x', turnId: one.result.turn.id });
  assert.deepEqual(late.error, { code: -32600, message: NOT_RUNNING });
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(s.events.filter((e) => e.type === 'turn_end').length, 1, 'the running turn was not stopped');
  assert.deepEqual((await tui.ask('turn/interrupt', { threadId: 'x', turnId: busy.result.turn.id })).result, {});
  assert.equal((await s.session.turnEnd()).status, 'interrupted');
  tui.close();
});

test("a client hears the thread only once it resumes it, and is answered for the session's hooks and plugins itself (none)", { timeout: 30_000 }, async (t) => {
  const s = await attachedSession(t);
  const quiet = client(s.session, s.door);
  const tui = client(s.session, s.door);
  const resumed = await tui.ask('thread/resume', { excludeTurns: true });
  assert.ok(resumed.result.thread.id);
  assert.equal(resumed.result.thread.turns, undefined, "the client's excludeTurns is kept");
  assert.deepEqual((await tui.ask('hooks/list', { cwds: ['/w'] })).result, { data: [{ cwd: '/w', hooks: [], warnings: [], errors: [] }] });
  assert.deepEqual((await tui.ask('plugin/installed', { cwds: ['/w'] })).result, { marketplaces: [], marketplaceLoadErrors: [] });
  await s.session.send('from the console');
  assert.equal((await s.session.turnEnd()).status, 'completed');
  await until(() => tui.got.some((m) => m.method === 'turn/completed'));
  // A client that never resumed the thread (nor started a turn) is sent none of it, as app-server sends a connection nothing
  // of a thread it has not subscribed to.
  assert.deepEqual(quiet.got.filter((m) => m.method), []);
  quiet.close();
  tui.close();
});

test("a client whose send throws loses its own messages only: another client and the session's turn go on", { timeout: 30_000 }, async (t) => {
  const s = await attachedSession(t);
  const broken = s.session.attach({ send: (m) => { if (m.method) throw new Error('socket gone'); } }, s.door);
  broken.receive({ id: 1, method: 'thread/resume', params: {} });
  const tui = client(s.session, s.door);
  await tui.ask('thread/resume', {});
  await s.session.send('first');
  assert.equal((await s.session.turnEnd()).status, 'completed');
  await until(() => tui.got.some((m) => m.method === 'turn/completed'));
  broken.close();
  tui.close();
});

test("a turn that starts and ends while a client's resume is unanswered reaches that client after the answer", { timeout: 30_000 }, async (t) => {
  const s = await attachedSession(t, { env: { FAKE_CODEX_CLIENT_RESUME_MS: '3000' } });
  await s.session.send('first');
  await s.session.turnEnd();
  const tui = client(s.session, s.door);
  const resuming = tui.ask('thread/resume', { excludeTurns: true });
  // The client's resume waits on app-server; the console's turn runs meanwhile, on the drive the client woke.
  await new Promise((r) => setTimeout(r, 300));
  await s.session.send('during the resume');
  assert.equal((await s.session.turnEnd()).status, 'completed');
  assert.ok(!tui.got.some((m) => m.id !== undefined), 'the turn ended while the resume was unanswered');
  const answer = await resuming;
  assert.ok(answer.result.thread.id);
  await until(() => tui.got.some((m) => m.method === 'turn/completed'));
  const at = tui.got.indexOf(answer);
  assert.ok(tui.got.findIndex((m) => m.method === 'turn/completed') > at, 'sent after the answer');
  tui.close();
});

test("two clients' turns at once are two turns of the session, each answered with its own", { timeout: 30_000 }, async (t) => {
  const s = await attachedSession(t);
  const a = client(s.session, s.door);
  const b = client(s.session, s.door);
  const [one, two] = await Promise.all([
    a.ask('turn/start', { input: [{ type: 'text', text: 'from a' }] }),
    b.ask('turn/start', { input: [{ type: 'text', text: 'from b' }] }),
  ]);
  assert.ok(one.result?.turn?.id && two.result?.turn?.id, JSON.stringify([one, two]));
  assert.notEqual(one.result.turn.id, two.result.turn.id);
  // The session tracks the later turn's own end: it is not settled by the first one's.
  assert.equal((await s.session.turnEnd()).status, 'completed');
  assert.equal((await s.transcript()).filter((d) => d.type === 'turn').length, 2);
  assert.deepEqual(texts(await s.transcript(), 'assistant').sort(), ['echo: from a', 'echo: from b']);
  a.close();
  b.close();
});

test("a folder a client names is not sent to app-server: the session's own are used", { timeout: 30_000 }, async (t) => {
  const s = await attachedSession(t, { env: (dir) => ({ FAKE_CODEX_FRAMES: join(dir, 'frames') }) });
  const tui = client(s.session, s.door);
  await tui.ask('thread/resume', {});
  await tui.ask('skills/list', { cwds: ['/elsewhere'], forceReload: true });
  await tui.ask('config/read', { cwd: '/elsewhere', includeLayers: true });
  const frames = readFileSync(join(s.dir, 'frames'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l).frame);
  const asked = frames.filter((f) => f.method === 'skills/list' || f.method === 'config/read');
  assert.equal(asked.length, 2);
  assert.ok(asked.every((f) => !JSON.stringify(f.params).includes('/elsewhere')), JSON.stringify(asked));
  assert.equal(asked.find((f) => f.method === 'skills/list').params.forceReload, true);
  tui.close();
});

/** The hub alone, on a link whose resume is answered when the test says (`release`), and a door that starts each turn at once. */
function bareHub() {
  let release;
  const gate = new Promise((r) => (release = r));
  const hub = new CodexAttachHub({ wake: () => {} });
  hub.link({ init: {}, threadId: 'run-thread', request: async (method) => (method === 'thread/resume' ? (await gate, { thread: { id: 'run-thread' } }) : {}) });
  let n = 0;
  const turn = () => {
    const id = `turn-${++n}`;
    hub.notify({ method: 'turn/started', params: { turn: { id } } });
    hub.notify({ method: 'turn/completed', params: { turn: { id } } });
    return id;
  };
  const door = { submit: async (_text, id) => void setTimeout(() => { const t = `turn-${n + 1}`; hub.started(id, { turn: { id: t } }); turn(); }, 0), interrupt: async () => {} };
  const got = [];
  const attached = hub.join({ send: (m) => got.push(m) }, door);
  const tick = () => new Promise((r) => setTimeout(r, 20));
  return { hub, release, door, got, attached, turn, tick };
}

test("a turn is over for the clients from the end they are sent until the next begins, whatever began it; a sub-agent's end is not the turn's", () => {
  const { hub } = bareHub();
  const turn = (state, id, child) => hub.notify({ method: `turn/${state}`, params: { turn: { id } } }, child);
  assert.equal(hub.ended, false, "none ran yet");
  turn("started", "t-1");
  turn("completed", "child-1", true);
  assert.equal(hub.ended, false, "a sub-agent's");
  turn("completed", "t-1");
  assert.equal(hub.ended, true);
  hub.turnStarts();
  assert.equal(hub.ended, false, "the session's next turn");
  turn("started", "t-2");
  turn("completed", "t-2");
  hub.started("s-3", { turn: { id: "t-3" } });
  assert.equal(hub.ended, false, "answered, not yet announced");
  turn("completed", "t-2");
  assert.equal(hub.ended, false, "an end said late is not the running one's");
});

test("a main thread's end is not the turn's while the session's turn goes on past it: its sub-agents work, or the app-server died and a next drive takes it up", () => {
  const { hub } = bareHub();
  const turn = (state, id, goesOn) => hub.notify({ method: `turn/${state}`, params: { turn: { id } } }, false, goesOn);
  turn("started", "t-1");
  turn("completed", "t-1", true);
  assert.equal(hub.ended, false, "its sub-agents work");
  hub.turnOver();
  assert.equal(hub.ended, true, "the last of them is done");
  for (const [n, drive, over] of [[2, new AbortController().signal, false], [3, AbortSignal.abort(), true]]) {
    const link = { init: {}, threadId: "run-thread", request: async () => ({}) };
    hub.link(link);
    turn("started", `t-${n}`);
    hub.unlink(link, drive);
    assert.equal(hub.ended, over, over ? "stopped with its drive" : "cut by its app-server's death alone");
  }
});

test("a client that starts a turn before its resume is answered hears that turn once", async () => {
  const h = bareHub();
  h.attached.receive({ id: 1, method: 'thread/resume', params: {} });
  h.attached.receive({ id: 2, method: 'turn/start', params: { input: [{ type: 'text', text: 'early' }] } });
  await h.tick();
  assert.ok(h.got.some((m) => m.id === 2 && m.result), 'the turn started before the resume was answered');
  h.release();
  await h.tick();
  assert.ok(h.got.some((m) => m.id === 1 && m.result));
  assert.equal(h.got.filter((m) => m.method === 'turn/completed').length, 1);
  h.attached.close();
});

test("a client that unsubscribes while its resume is unanswered stays unsubscribed", async () => {
  const h = bareHub();
  h.attached.receive({ id: 1, method: 'thread/resume', params: {} });
  h.attached.receive({ id: 2, method: 'thread/unsubscribe', params: {} });
  await h.tick();
  h.turn();
  h.release();
  await h.tick();
  h.turn();
  await h.tick();
  assert.deepEqual(h.got.filter((m) => m.method), []);
  h.attached.close();
});

test("a client's turn queued behind a turn that fails is still started, not answered with the failure", { timeout: 30_000 }, async (t) => {
  // The first turn's app-server dies on each try, past its restarts: that turn fails. The second client's turn waits its
  // admission meanwhile, then goes in with the recovery of the first, and is answered with that turn.
  const s = await attachedSession(t, { script: ['die', 'die', 'die', 'after'] });
  const a = client(s.session, s.door);
  const b = client(s.session, s.door);
  const first = a.ask('turn/start', { input: [{ type: 'text', text: 'x' }] });
  await new Promise((r) => setTimeout(r, 100));
  const second = b.ask('turn/start', { input: [{ type: 'text', text: 'queued' }], clientUserMessageId: 'queued-b' });
  await first;
  const answered = await second;
  assert.ok(answered.result?.turn?.id, JSON.stringify(answered));
  a.close();
  b.close();
});

function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

test("a client's second resume before its first is answered keeps what the first was keeping: a turn between them reaches it once", async () => {
  const gates = [];
  const hub = new CodexAttachHub({ wake: () => {} });
  hub.link({ init: {}, threadId: 'run-thread', request: (method) => (method === 'thread/resume' ? new Promise((r) => gates.push(() => r({ thread: { id: 'run-thread', turns: [] } }))) : Promise.resolve({})) });
  const got = [];
  const attached = hub.join({ send: (m) => got.push(m) }, { submit: async () => {}, interrupt: async () => {} });
  const tick = () => new Promise((r) => setTimeout(r, 20));
  attached.receive({ id: 1, method: 'thread/resume', params: { excludeTurns: true } });
  await tick();
  hub.notify({ method: 'turn/started', params: { turn: { id: 'between' } } });
  hub.notify({ method: 'turn/completed', params: { turn: { id: 'between' } } });
  attached.receive({ id: 2, method: 'thread/resume', params: { excludeTurns: true } });
  await tick();
  gates[0]();
  await tick();
  gates[1]();
  await tick();
  assert.ok(got.some((m) => m.id === 1 && m.result) && got.some((m) => m.id === 2 && m.result));
  assert.equal(got.filter((m) => m.method === 'turn/completed' && m.params.turn.id === 'between').length, 1, JSON.stringify(got));
  hub.notify({ method: 'turn/started', params: { turn: { id: 'after' } } });
  assert.ok(got.some((m) => m.method === 'turn/started' && m.params.turn.id === 'after'), 'subscribed once both are answered');
  attached.close();
});

test("a correction naming a turn that is not running is refused and starts nothing; one naming the running turn is the run's next message", async () => {
  const submitted = [];
  const hub = new CodexAttachHub({ wake: () => {} });
  hub.link({ init: {}, threadId: 'run-thread', request: async () => ({}) });
  const got = [];
  const attached = hub.join({ send: (m) => got.push(m) }, { submit: async (text) => void submitted.push(text), interrupt: async () => {} });
  const tick = () => new Promise((r) => setTimeout(r, 20));
  attached.receive({ id: 1, method: 'turn/steer', params: { expectedTurnId: 'gone', input: [{ type: 'text', text: 'no turn runs' }] } });
  await tick();
  hub.notify({ method: 'turn/started', params: { turn: { id: 'live' } } });
  attached.receive({ id: 2, method: 'turn/steer', params: { expectedTurnId: 'gone', input: [{ type: 'text', text: 'stale' }] } });
  await tick();
  assert.deepEqual(got, [
    { id: 1, error: { code: -32600, message: 'no active turn to steer' } },
    { id: 2, error: { code: -32600, message: 'expected active turn id `gone` but found `live`' } },
  ]);
  assert.deepEqual(submitted, []);
  attached.receive({ id: 3, method: 'turn/steer', params: { expectedTurnId: 'live', input: [{ type: 'text', text: 'on time' }] } });
  await tick();
  assert.deepEqual(got.find((m) => m.id === 3)?.result, { turnId: 'live' });
  assert.deepEqual(submitted, ['on time']);
  assert.deepEqual(got.filter((m) => m.method === 'warning'), []);
  attached.close();
});

test("a request waiting for a drive that will not come is refused at once, not left to the link's wait", async () => {
  const hub = new CodexAttachHub({ wake: () => {}, linkWaitMs: 20_000 });
  const got = [];
  const attached = hub.join({ send: (m) => got.push(m) }, { submit: async () => {}, interrupt: async () => {} });
  attached.receive({ id: 1, method: 'thread/read', params: {} });
  await new Promise((r) => setTimeout(r, 20));
  hub.refuseWaiting(DRIVE_DOWN);
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(got.find((m) => m.id === 1)?.error?.message, DRIVE_DOWN);
  attached.close();
});

test("a client attaching to an idle session whose woken drive fails at once is answered with the failure, and its next request starts a drive", { timeout: 30_000 }, async (t) => {
  const s = await attachedSession(t, { graceMs: 100, env: (dir) => ({ FAKE_CODEX_DIE_ON: `thread/resume ${join(dir, 'died')}` }) });
  await s.session.send('first');
  assert.equal((await s.session.turnEnd()).status, 'completed');
  // Past the grace: no drive is live.
  await new Promise((r) => setTimeout(r, 600));
  const tui = client(s.session, s.door);
  const asked = Date.now();
  const refused = await tui.ask('thread/read', {});
  assert.equal(refused.error?.message, DRIVE_DOWN, JSON.stringify(refused));
  assert.ok(Date.now() - asked < 10_000, `answered at once, not after the 20 s link wait: ${Date.now() - asked} ms`);
  const read = await tui.ask('thread/read', {});
  assert.ok(read.result?.thread?.id, JSON.stringify(read));
  tui.close();
});

// The short one's whole drive is under the 2 s below which a drive a client woke is not followed by another (REWAKE_AFTER_MS).
for (const [which, linger] of [['long', '1'], ['short', '400']]) test(`a client that joins while a ${which} drive with no client is ending is answered by the next drive, not by the app-server that is exiting`, { timeout: 30_000 }, async (t) => {
  // FAKE_CODEX_LINGER: app-server outlives its closed stdin, answering nothing, so the drive's end is there to join.
  const s = await attachedSession(t, { graceMs: 100, env: (dir) => ({ FAKE_CODEX_LINGER: linger, FAKE_CODEX_LOG: join(dir, 'methods') }) });
  await s.session.send('first');
  const closed = () => existsSync(join(s.dir, 'methods')) && readFileSync(join(s.dir, 'methods'), 'utf8').includes('stdin closed');
  await until(closed);
  const tui = client(s.session, s.door);
  const asked = Date.now();
  const resumed = await tui.ask('thread/resume', {});
  assert.ok(resumed.result?.thread?.id, JSON.stringify(resumed));
  assert.ok(Date.now() - asked < 10_000, `answered by the next drive, not after the 20 s link wait: ${Date.now() - asked} ms`);
  tui.close();
});

test("a client naming another client's waiting id gets an id of its own: it cannot take the other's start", async () => {
  const submitted = [];
  const hub = new CodexAttachHub({ wake: () => {} });
  hub.link({ init: {}, threadId: 'run-thread', request: async () => ({}) });
  const door = { submit: async (_text, id) => void submitted.push(id), interrupt: async () => {} };
  const a = [], b = [];
  const one = hub.join({ send: (m) => a.push(m) }, door);
  const two = hub.join({ send: (m) => b.push(m) }, door);
  const tick = () => new Promise((r) => setTimeout(r, 20));
  one.receive({ id: 1, method: 'turn/start', params: { clientUserMessageId: 'mine', input: [{ type: 'text', text: 'a' }] } });
  await tick();
  two.receive({ id: 1, method: 'turn/start', params: { clientUserMessageId: 'mine', input: [{ type: 'text', text: 'b' }] } });
  await tick();
  assert.equal(submitted[0], 'mine');
  assert.notEqual(submitted[1], 'mine', 'the second client is given a fresh id');
  hub.started('mine', { turn: { id: 'turn-a' } });
  await tick();
  assert.equal(a.find((m) => m.id === 1)?.result?.turn?.id, 'turn-a');
  assert.equal(b.find((m) => m.id === 1), undefined, "the other client's start is not answered with it");
  hub.started(submitted[1], { turn: { id: 'turn-b' } });
  await tick();
  assert.equal(b.find((m) => m.id === 1)?.result?.turn?.id, 'turn-b');
  one.close();
  two.close();
});

test("a send followed at once by an interrupt, with no turn running and no clients, is the session's next turn, as it was before attach: the interrupt finds no turn to stop", { timeout: 30_000 }, async (t) => {
  const s = await attachedSession(t, { attach: false });
  await s.session.send('first');
  assert.equal((await s.session.turnEnd()).status, 'completed');
  const sent = s.session.send('second');
  const stopped = s.session.interrupt();
  await Promise.all([sent, stopped]);
  assert.equal((await s.session.turnEnd()).status, 'completed');
  assert.deepEqual(texts(await s.transcript(), 'assistant'), ['echo: first', 'echo: second']);
});

test("a subscribed client that resumes again and leaves before the answer is not subscribed again by it", async () => {
  const h = bareHub();
  h.attached.receive({ id: 1, method: 'turn/start', params: { input: [{ type: 'text', text: 'subscribes' }] } });
  await h.tick();
  h.attached.receive({ id: 2, method: 'thread/resume', params: {} });
  await h.tick();
  h.attached.close();
  const before = h.got.length;
  h.release();
  await h.tick();
  h.turn();
  await h.tick();
  assert.equal(h.got.length, before, 'nothing is sent to a client that left');
});

/** A hub whose resumes are each answered when the test says (`answer(i)`, in order of asking), and two clients: `a`, the
 *  one under test, and `b`, another client whose turns the session runs. */
function heldResumesHub() {
  const gates = [];
  const hub = new CodexAttachHub({ wake: () => {} });
  hub.link({ init: {}, threadId: 'run-thread', request: (method) => (method === 'thread/resume' ? new Promise((r) => gates.push(() => r({ thread: { id: 'run-thread', turns: [] } }))) : Promise.resolve({})) });
  let n = 0;
  const door = { submit: async (_text, id) => void setTimeout(() => { const turn = `turn-${++n}`; hub.started(id, { turn: { id: turn } }); hub.notify({ method: 'turn/started', params: { turn: { id: turn } } }); hub.notify({ method: 'turn/completed', params: { turn: { id: turn } } }); }, 0), interrupt: async () => {} };
  const a = { got: [] };
  a.attached = hub.join({ send: (m) => a.got.push(m) }, door);
  const b = { got: [] };
  b.attached = hub.join({ send: (m) => b.got.push(m) }, door);
  const tick = () => new Promise((r) => setTimeout(r, 20));
  return { hub, a, b, answer: (i) => gates[i](), tick };
}

test("a client on the thread that resumes again and unsubscribes before that answer stays unsubscribed: the late answer does not subscribe it, nor does another client's turn reach it", async () => {
  const h = heldResumesHub();
  h.a.attached.receive({ id: 1, method: 'thread/resume', params: {} });
  await h.tick();
  h.answer(0);
  await h.tick();
  assert.ok(h.a.got.some((m) => m.id === 1 && m.result), 'on the thread');
  h.a.attached.receive({ id: 2, method: 'thread/resume', params: {} });
  await h.tick();
  h.a.attached.receive({ id: 3, method: 'thread/unsubscribe', params: {} });
  await h.tick();
  h.answer(1);
  await h.tick();
  const from = h.a.got.length;
  // Another client's turn: the session's notifications go on, to it alone.
  h.b.attached.receive({ id: 1, method: 'turn/start', params: { input: [{ type: 'text', text: 'b' }] } });
  await h.tick();
  assert.ok(h.b.got.some((m) => m.method === 'turn/completed'), 'the other client hears its turn');
  assert.deepEqual(h.a.got.slice(from).filter((m) => m.method), [], 'nothing reaches the client that unsubscribed');
  h.a.attached.close();
  h.b.attached.close();
});

test("a client on the thread that resumes again and closes before that answer gets nothing more: the late answer does not subscribe it, and the hub keeps none of it", async () => {
  const h = heldResumesHub();
  h.a.attached.receive({ id: 1, method: 'thread/resume', params: {} });
  await h.tick();
  h.answer(0);
  await h.tick();
  assert.ok(h.a.got.some((m) => m.id === 1 && m.result), 'on the thread');
  h.a.attached.receive({ id: 2, method: 'thread/resume', params: {} });
  await h.tick();
  h.a.attached.close();
  const closedAt = h.a.got.length;
  h.answer(1);
  await h.tick();
  h.b.attached.receive({ id: 1, method: 'turn/start', params: { input: [{ type: 'text', text: 'b' }] } });
  await h.tick();
  assert.ok(h.b.got.some((m) => m.method === 'turn/completed'), 'the other client hears its turn');
  assert.deepEqual(h.a.got.slice(closedAt).map((m) => m.method ?? m.id), [], 'nothing is sent after close');
  assert.equal(h.hub.size, 1, 'the closed client is not counted');
  h.b.attached.close();
  assert.equal(h.hub.size, 0);
});

/** A session whose first claim's turn the gate parked on a `lookup` call before its intent, then let go; its next claim
 *  open with the stopped turn settled. `ran`: the call's runs. `rollout()`: the lines the next Codex resumes from. */
async function stoppedOnUnstartedCall(t, env = {}) {
  const dir = mkdtempSync(join(ROOT, 'unstarted-'));
  const file = join(dir, 'script.json');
  writeFileSync(file, JSON.stringify(['call lookup {"q":"x"}']));
  const ran = [];
  const lookup = { name: 'lookup', description: 'Look a thing up.', inputSchema: { type: 'object', properties: { q: { type: 'string' } } }, replay: 'never', call: async (args) => { ran.push(args); return { text: 'found' }; } };
  const adapter = codexAdapter({
    model: 'luna-test',
    provider: { origin: 'https://provider.invalid', credential: () => 'provider-secret' },
    price: () => 0,
    sessionsDir: join(dir, 'sessions'),
    standIn: { command: process.execPath, args: [FAKE], env: { FAKE_CODEX_SCRIPT: file, ...env } },
    attach: { graceMs: 300, linkWaitMs: 20_000 },
  });
  const spec = { key: 'u1', label: 'root', system: [], tools: [lookup], context: 'fresh' };
  const store = memorySessionStore();
  const models = { beforeRequest: async () => ({ turn: 0 }), afterRequest: async () => {} };
  const first = new AbortController();
  let parked;
  const wasParked = new Promise((resolve) => (parked = resolve));
  const a = await adapter.open(spec, { writer: await store.open('u1'), models, signal: first.signal, onEvent: () => {}, gate: async () => (parked(), { park: true }) });
  await a.send('go');
  await wasParked;
  first.abort();
  await a.turnEnd().catch(() => undefined);
  await a.close();
  const callId = JSON.stringify(await store.read('u1')).match(/call_[A-Za-z0-9_-]+/)?.[0];
  const b = await adapter.open(spec, { writer: await store.open('u1'), models, signal: new AbortController().signal, onEvent: () => {}, gate: async () => 'allow' });
  t.after(() => b.close());
  assert.equal(b.state, 'open_turn');
  await b.settleOpenTurn();
  const rollout = async () => {
    const drive = await openDrive({ writer: await store.open('u1'), signal: new AbortController().signal });
    const journal = new NativeJournal(drive);
    const thread = journal.records('codex.thread').at(-1)?.data;
    return thread ? (await journal.read(`rollout:${thread.threadId}`)).map((record) => JSON.parse(record.data)) : [];
  };
  return { b, ran, rollout, dir };
}

/** The calls in `lines` with no output line, and each call's outputs. */
function callsIn(lines) {
  const calls = lines.filter((l) => l.payload?.type === 'function_call').map((l) => l.payload.call_id);
  const outputs = (id) => lines.filter((l) => l.payload?.type === 'function_call_output' && l.payload.call_id === id).map((l) => l.payload.output);
  return { dangling: calls.filter((id) => outputs(id).length === 0), outputs: Object.fromEntries(calls.map((id) => [id, outputs(id)])) };
}

test("a stopped turn's unstarted call is settled the same way whether the next turn is a plain send or a client's after an attach: run once, its output in the rollout, nothing left dangling, and the attach alone runs nothing", { timeout: 90_000 }, async (t) => {
  // (a) A plain send.
  const plain = await stoppedOnUnstartedCall(t);
  await plain.b.send('next');
  assert.equal((await plain.b.turnEnd()).status, 'completed');
  const a = callsIn(await plain.rollout());
  // (b) A client attaches (no turn), then starts its own.
  const attached = await stoppedOnUnstartedCall(t);
  const tui = client(attached.b, { submit: (text, id) => attached.b.send(text, { id }), interrupt: async () => {} });
  assert.ok((await tui.ask('thread/read', {})).result?.thread);
  await new Promise((r) => setTimeout(r, 500));
  assert.deepEqual(attached.ran, [], 'the attach ran no call');
  const started = await tui.ask('turn/start', { input: [{ type: 'text', text: 'next' }] });
  assert.ok(started.result?.turn?.id, JSON.stringify(started));
  assert.equal((await attached.b.turnEnd()).status, 'completed');
  const b = callsIn(await attached.rollout());
  tui.close();
  // The same outcome for the call on both paths.
  assert.deepEqual(plain.ran, [{ q: 'x' }], 'a plain send runs it once');
  assert.deepEqual(attached.ran, plain.ran, 'a client turn after an attach runs it the same');
  assert.deepEqual(a.dangling, [], 'no call left without its output for the next request');
  assert.deepEqual(b.dangling, []);
  assert.deepEqual(Object.values(b.outputs), Object.values(a.outputs));
  assert.deepEqual(Object.values(a.outputs), [['found']]);
});

test("a turn the hub or the door refuses subscribes no one: a client whose stale steer or refused start failed hears no other client's turn", async () => {
  const h = bareHub();
  h.attached.receive({ id: 0, method: 'thread/resume', params: {} });
  h.release();
  await h.tick();
  assert.ok(h.got[0].result.thread);
  const viewer = { got: [] };
  const envelope = { code: 'input_invalid' };
  const refusing = { submit: async () => { throw Object.assign(new Error('a viewer: no turns'), { envelope }); }, interrupt: async () => {} };
  viewer.attached = h.hub.join({ send: (m) => viewer.got.push(m) }, refusing);
  // No turn running: a steer is refused before the door. Then a start the door refuses.
  viewer.attached.receive({ id: 1, method: 'turn/steer', params: { input: [{ type: 'text', text: 'late' }], expectedTurnId: 'gone' } });
  viewer.attached.receive({ id: 2, method: 'turn/start', params: { input: [{ type: 'text', text: 'mine' }] } });
  await h.tick();
  const message = 'agentrun: a viewer: no turns';
  assert.deepEqual(viewer.got, [
    { id: 1, error: { code: -32600, message: 'no active turn to steer' } },
    { method: 'warning', params: { threadId: 'run-thread', message } },
    { id: 2, error: { code: -32000, message, data: envelope } },
  ]);
  assert.deepEqual(h.got.slice(1), [], 'the subscribed client heard a private refusal');
  // Another client's turn: the session's notifications go to it alone.
  h.attached.receive({ id: 1, method: 'turn/start', params: { input: [{ type: 'text', text: 'theirs' }] } });
  await h.tick();
  assert.ok(h.got.some((m) => m.method === 'turn/completed'), 'the other client hears its turn');
  assert.ok(!h.got.some((m) => m.method === 'warning'));
  assert.deepEqual(viewer.got.slice(3), [], 'a client whose turn was refused was subscribed');
  viewer.attached.close();
  h.attached.close();
});

/** The hub alone, its turns begun, streamed and ended when the test says; `join(door)` a client on its own door. A door
 *  `taking(ms)` queues a message after `ms` and its turn then runs whole; `refusing(ms)` refuses it after `ms`. */
function turnHub() {
  const hub = new CodexAttachHub({ wake: () => {} });
  hub.link({ init: {}, threadId: 'run-thread', request: async () => ({ thread: { id: 'run-thread' } }) });
  let n = 0;
  const begin = () => {
    const id = `turn-${++n}`;
    hub.notify({ method: 'turn/started', params: { turn: { id } } });
    return id;
  };
  const item = (id) => hub.notify({ method: 'item/agentMessage/delta', params: { turn: { id }, delta: 'x' } });
  const end = (id) => hub.notify({ method: 'turn/completed', params: { turn: { id } } });
  const pause = (ms) => new Promise((r) => setTimeout(r, ms));
  const taking = (ms = 0) => ({ submit: async (_text, clientId) => { await pause(ms); setTimeout(() => { hub.started(clientId, { turn: { id: `turn-${n + 1}` } }); const id = begin(); item(id); end(id); }, 0); }, interrupt: async () => {} });
  const refusing = (ms = 0) => ({ submit: async () => { await pause(ms); throw new Error('a viewer: no turns'); }, interrupt: async () => {} });
  const join = (door) => {
    const c = { got: [] };
    c.attached = hub.join({ send: (m) => c.got.push(m) }, door);
    return c;
  };
  const heard = (c) => c.got.filter((m) => m.method).map((m) => m.method);
  return { hub, begin, item, end, pause, taking, refusing, join, heard };
}
const said = (text) => ({ input: [{ type: 'text', text }] });

test("a steer the door refuses while a turn runs subscribes no one: its client hears neither the rest of that turn nor a later one", async () => {
  const h = turnHub();
  const other = h.join(h.taking());
  const viewer = h.join(h.refusing());
  const running = h.begin();
  viewer.attached.receive({ id: 1, method: 'turn/steer', params: { ...said('steer'), expectedTurnId: running } });
  await h.pause(20);
  const message = 'agentrun: a viewer: no turns';
  assert.deepEqual(viewer.got, [
    { method: 'warning', params: { threadId: 'run-thread', message } },
    { id: 1, error: { code: -32000, message } },
  ]);
  h.item(running);
  h.end(running);
  other.attached.receive({ id: 1, method: 'turn/start', params: said('theirs') });
  await h.pause(50);
  assert.ok(h.heard(other).includes('turn/completed'), 'the other client hears its turn');
  assert.deepEqual(viewer.got.slice(2), [], 'a client whose steer was refused was subscribed');
});

test("a steer the door takes subscribes its client for the rest of the running turn", async () => {
  const h = turnHub();
  // A steer is the run's next message: the door queues it, and it starts no turn of its own.
  const steerer = h.join({ submit: async () => {}, interrupt: async () => {} });
  const running = h.begin();
  steerer.attached.receive({ id: 1, method: 'turn/steer', params: { ...said('more'), expectedTurnId: running } });
  await h.pause(20);
  assert.deepEqual(steerer.got.find((m) => m.id === 1)?.result, { turnId: running });
  h.item(running);
  h.end(running);
  assert.deepEqual(h.heard(steerer), ['item/agentMessage/delta', 'turn/completed']);
});

test("a client that unsubscribes while the door takes its start is answered, and not subscribed by it", async () => {
  const h = turnHub();
  const tui = h.join(h.taking(60));
  tui.attached.receive({ id: 1, method: 'turn/start', params: said('mine') });
  await h.pause(10);
  tui.attached.receive({ id: 2, method: 'thread/unsubscribe', params: {} });
  await h.pause(150);
  assert.ok(tui.got.find((m) => m.id === 1)?.result?.turn?.id, 'its start is still answered');
  const later = h.begin();
  h.end(later);
  assert.deepEqual(h.heard(tui), [], 'an unsubscribed client was subscribed by its start');
});

test("a client that closes while the door takes its start is sent nothing after its close and kept nowhere", async () => {
  const h = turnHub();
  const keeper = h.join(h.taking());
  const tui = h.join(h.taking(60));
  tui.attached.receive({ id: 1, method: 'turn/start', params: said('mine') });
  await h.pause(10);
  tui.attached.close();
  const closedAt = tui.got.length;
  await h.pause(150);
  const later = h.begin();
  h.end(later);
  keeper.attached.receive({ id: 1, method: 'turn/start', params: said('kept') });
  await h.pause(50);
  assert.deepEqual(tui.got.slice(closedAt), [], 'a closed client was sent something');
  assert.equal(h.hub.size, 1);
});

test("a client's turn that comes while an attach's app-server starts, after a stopped turn left a call unstarted, is not that drive's: the call runs once and nothing is left dangling", { timeout: 90_000 }, async (t) => {
  const pidFile = join(tmpdir(), `agentrun-attach-startup-${process.pid}-${Date.now()}`);
  t.after(() => rmSync(pidFile, { force: true }));
  // Each app-server answers its initialize 1.5 s late: the woken drive has looked at its inbox (empty) and waits on it.
  const s = await stoppedOnUnstartedCall(t, { FAKE_CODEX_START_MS: '1500', FAKE_CODEX_PID: pidFile });
  rmSync(pidFile, { force: true });
  const tui = client(s.b, { submit: (text, id) => s.b.send(text, { id }), interrupt: async () => {} });
  const read = tui.ask('thread/read', {});
  // The attach's app-server is up, not yet initialized: the turn comes before the drive's first look at its inbox.
  await until(() => existsSync(pidFile));
  const started = await tui.ask('turn/start', { input: [{ type: 'text', text: 'next' }] });
  assert.ok(started.result?.turn?.id, JSON.stringify(started));
  assert.equal((await s.b.turnEnd()).status, 'completed');
  await read;
  const after = callsIn(await s.rollout());
  tui.close();
  assert.deepEqual(s.ran, [{ q: 'x' }], "the stopped turn's call runs once, before the turn");
  assert.deepEqual(after.dangling, [], 'no call left without its output for the next request');
  assert.deepEqual(Object.values(after.outputs), [['found']]);
});

test('a list of sub-agents holds those under the thread a client names, at any depth', async () => {
  const parents = { a: 'run-thread', b: 'run-thread', 'a-1': 'a', 'a-1-1': 'a-1' };
  const hub = new CodexAttachHub({ log: () => {} });
  hub.link({ init: {}, threadId: 'run-thread', children: () => new Map(Object.keys(parents).map((id) => [id, false])), request: async (_method, { threadId }) => ({ thread: { id: threadId, parentThreadId: parents[threadId] } }) });
  const answers = new Map();
  const tui = hub.join({ send: (m) => answers.get(m.id)?.(m) }, { submit: async () => {}, interrupt: async () => {} });
  const list = async (params, id = answers.size + 1) => (await new Promise((resolve) => (answers.set(id, resolve), tui.receive({ id, method: 'thread/list', params })))).result.data.map((one) => one.id);
  assert.deepEqual(await list({ ancestorThreadId: 'run-thread' }), ['a', 'b', 'a-1', 'a-1-1']);
  assert.deepEqual(await list({ ancestorThreadId: 'a' }), ['a-1', 'a-1-1']);
  assert.deepEqual(await list({ ancestorThreadId: 'b' }), []);
  assert.deepEqual(await list({ parentThreadId: 'a' }), ['a-1']);
  tui.close();
});

for (const before of ['once one was linked', 'on a session just opened again', 'as its app-server starts']) test(`a sub-agent is sent no turn while no app-server knows it: ${before}`, async () => {
  const was = before === 'once one was linked';
  const hub = new CodexAttachHub({ log: () => {}, ...(was ? {} : { children: () => ['child-thread'] }) });
  const link = { init: {}, threadId: 'run-thread', children: () => new Map(was ? [['child-thread', false]] : []), request: async () => ({}) };
  if (before !== 'on a session just opened again') hub.link(link);
  if (was) hub.unlink(link);
  const sent = [];
  let answered;
  const answer = new Promise((resolve) => (answered = resolve));
  const tui = hub.join({ send: (m) => m.id === 1 && answered(m) }, { submit: async (text) => void sent.push(text), interrupt: async () => {} });
  tui.receive({ id: 1, method: 'turn/start', params: { threadId: 'child-thread', input: [{ type: 'text', text: 'to the sub-agent' }] } });
  assert.match((await answer).error.message, /sub-agent takes its work/);
  assert.deepEqual(sent, [], 'nothing goes to the run');
  tui.close();
});

test("a client that unsubscribes from a sub-agent's thread hears nothing of it until it resumes it, and still hears the run's", async () => {
  const hub = new CodexAttachHub({ log: () => {} });
  hub.link({ init: {}, threadId: 'run-thread', children: () => new Map([['a', false], ['b', false]]), request: async (_method, { threadId }) => ({ thread: { id: threadId } }) });
  const got = [];
  const [tui, other] = [got, []].map((to) => hub.join({ send: (m) => to.push(m) }, { submit: async () => {}, interrupt: async () => {} }));
  const ask = async (method, threadId) => (tui.receive({ id: got.length + 1, method, params: { threadId } }), await new Promise((r) => setTimeout(r, 20)));
  const heard = () => {
    const from = got.length;
    for (const threadId of ['run-thread', 'a', 'b']) hub.notify({ method: 'item/completed', params: { threadId, item: {} } }, threadId !== 'run-thread');
    return got.slice(from).map((m) => m.params.threadId);
  };
  await ask('thread/resume', 'run-thread');
  assert.deepEqual(heard(), ['run-thread', 'a', 'b']);
  await ask('thread/unsubscribe', 'a');
  assert.deepEqual(heard(), ['run-thread', 'b']);
  await ask('thread/resume', 'a');
  assert.deepEqual(heard(), ['run-thread', 'a', 'b']);
  for (const one of [tui, other]) one.close();
});

test("a person's command's record goes into the run's thread as Codex keeps one, once a drive is linked; no client method reaches it", async () => {
  const asked = [];
  const hub = new CodexAttachHub({ wake: () => {} });
  const recorded = hub.record('<user_shell_command>\n<command>\nls\n</command>\n</user_shell_command>');
  // No drive yet: the record waits for one, then goes on its connection, into the run's thread whatever a client named.
  hub.link({ init: {}, threadId: 'run-thread', request: async (method, params) => (asked.push({ method, params }), {}) });
  await recorded;
  assert.deepEqual(asked, [{ method: 'thread/inject_items', params: { threadId: 'run-thread', items: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: '<user_shell_command>\n<command>\nls\n</command>\n</user_shell_command>' }] }] } }]);
  // A client's own inject is refused, as every method a client is not offered.
  const replies = [];
  const joined = hub.join({ send: (m) => replies.push(m) }, { submit: async () => {}, interrupt: async () => {} });
  joined.receive({ id: 1, method: 'thread/inject_items', params: { threadId: 'run-thread', items: [] } });
  joined.receive({ id: 2, method: 'thread/shellCommand', params: { threadId: 'run-thread', command: 'ls' } });
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.deepEqual(replies.map((r) => r.error?.code), [-32601, -32601]);
  assert.equal(asked.length, 1);
});

for (const [clientId, text] of [['recover:3', 'Continue.'], ['harness:retry:1', 'Retry the call.'], ['recover:3:first', 'A runner note.\n\nOne.']]) {
  test(`a runner note under ${clientId} remains a warning`, async () => {
    const hub = new CodexAttachHub({ submissions: () => [{ id: 'first', text: 'One.' }] });
    hub.link({ init: {}, threadId: 'th', request: async () => ({ thread: { id: 'th' } }) });
    const tui = client({ attach: hub.join.bind(hub) }, { submit: async () => {}, interrupt: async () => {} });
    await tui.ask('thread/resume');
    for (const method of ['item/started', 'item/completed']) hub.notify({ method, params: { threadId: 'th', item: { type: 'userMessage', id: 'i', clientId, content: [{ type: 'text', text }] } } });
    assert.deepEqual(tui.got.filter((m) => m.method), [{ method: 'warning', params: { threadId: 'th', message: text } }]);
    tui.close();
  });
}

test('both clients receive each recovered message once with its own paragraphs and id', async () => {
  const submissions = [{ id: 'first', text: 'One.\n\nStill one.' }, { id: 'second', text: 'Two.' }];
  const hub = new CodexAttachHub({ submissions: () => submissions });
  hub.link({ init: {}, threadId: 'th', request: async () => ({ thread: { id: 'th' } }) });
  const clients = [1, 2].map(() => client({ attach: hub.join.bind(hub) }, { submit: async () => {}, interrupt: async () => {} }));
  for (const tui of clients) await tui.ask('thread/resume');
  const item = { type: 'userMessage', id: 'i', clientId: 'recover:3:first,second', content: [{ type: 'text', text: 'One.\n\nStill one.\n\nTwo.' }] };
  for (const method of ['item/started', 'item/completed']) hub.notify({ method, params: { threadId: 'th', turnId: 'turn', item } });
  for (const tui of clients) {
    assert.ok(!tui.got.some((m) => m.method === 'warning'));
    const items = (method) => tui.got.filter((m) => m.method === method).map((m) => m.params.item);
    const done = items('item/completed');
    assert.deepEqual(items('item/started'), done);
    assert.equal(new Set(done.map((m) => m.id)).size, 2);
    assert.deepEqual(done.map((m) => [m.type, m.clientId, m.content]), submissions.map(({ id, text }) => ['userMessage', id, [{ type: 'text', text }]]));
    tui.close();
  }
  assert.equal(item.clientId, 'recover:3:first,second');
});

test('the runner\'s own user message (a recovery note, a nudge, a background process\'s end) is a warning to a client, never a user message it is shown as typed', () => {
  const hub = new CodexAttachHub();
  hub.link({ init: {}, threadId: 'th', request: async () => ({ thread: { id: 'th' } }) });
  const sent = [];
  hub.join({ send: (message) => sent.push(message) }, { submit: async () => {}, interrupt: async () => {} }).receive({ id: 1, method: 'thread/resume', params: {} });
  const item = (method, id, text, clientId) => ({ method, params: { threadId: 'th', item: { type: 'userMessage', id, clientId, content: [{ type: 'text', text }] } } });
  return new Promise((resolve) => setTimeout(resolve, 50)).then(() => {
    for (const [id, text, clientId] of [['i1', 'Background process 1 ended.', 'agentrun:background-ended:1'], ['i2', 'a person typed this', 'tui-1'], ['i3', 'and this, from a client that names none', null], ['i4', 'a person\'s, under the run\'s first id', 'agentrun:input'], ['i5', 'a person\'s, under its row\'s', 'agentrun:command:7']]) for (const method of ['item/started', 'item/completed']) hub.notify(item(method, id, text, clientId));
    const got = sent.filter((message) => message.method);
    assert.deepEqual(got.map((message) => [message.method, message.params.item?.id ?? message.params.message]), [['warning', 'Background process 1 ended.'], ['item/started', 'i2'], ['item/completed', 'i2'], ['item/started', 'i3'], ['item/completed', 'i3'], ['item/started', 'i4'], ['item/completed', 'i4'], ['item/started', 'i5'], ['item/completed', 'i5']]);
  });
});

test("a joining client is shown a thread's long outputs, and its oldest past the total, as their size; the thread itself and what is said live stay whole", async () => {
  const hub = new CodexAttachHub();
  const said = (output) => `[${JSON.stringify(output).length} characters, not shown again here: read them in the console]`;
  const long = 'x'.repeat(THREAD_OUTPUT_MAX);
  const command = (id, aggregatedOutput) => ({ type: 'commandExecution', id, command: 'make', aggregatedOutput, exitCode: 0 });
  const items = [
    { type: 'agentMessage', id: 'm', text: long },
    command('c1', long),
    command('c2', 'short'),
    command('c3', null),
    { type: 'dynamicToolCall', id: 'd', contentItems: [{ type: 'inputText', text: long }], success: true },
    { type: 'mcpToolCall', id: 't', result: { content: [{ type: 'text', text: long }], structuredContent: { long }, _meta: null } },
  ];
  const [d, t] = [items[4], items[5]];
  const shown = [
    items[0],
    command('c1', said(long)),
    items[2],
    items[3],
    { ...d, contentItems: [{ type: 'inputText', text: said(d.contentItems) }] },
    { ...t, result: { content: [{ type: 'text', text: said(t.result) }], structuredContent: null, _meta: null } },
  ];
  // Many outputs under the limit: the newest up to the total, the ones before them as their size.
  const some = 'y'.repeat(THREAD_OUTPUT_MAX - 2);
  const many = Array.from({ length: 100 }, (_, at) => command(`n${at}`, some));
  const thread = { id: 'run-thread', turns: [{ id: 'a', items: many }, { id: 'b', items }] };
  const before = structuredClone(thread);
  hub.link({ init: {}, threadId: 'run-thread', request: async (method) => (method === 'thread/turns/list' ? { data: [thread.turns[1]], nextCursor: null } : { thread }) });
  const got = [];
  const attached = hub.join({ send: (m) => got.push(m) }, {});
  const ask = async (id, method) => {
    attached.receive({ id, method, params: {} });
    for (let look = 0; look < 200 && !got.some((m) => m.id === id); look += 1) await new Promise((resolve) => setTimeout(resolve, 5));
    return got.find((m) => m.id === id)?.result;
  };
  const resumed = await ask(1, 'thread/resume');
  assert.deepEqual(resumed.thread.turns[1].items, shown);
  const whole = resumed.thread.turns[0].items.map((item) => item.aggregatedOutput === some);
  const kept = Math.floor((THREAD_OUTPUTS_MAX - JSON.stringify('short').length) / THREAD_OUTPUT_MAX);
  assert.deepEqual(whole, many.map((_, at) => at >= many.length - kept), 'the newest are the ones kept');
  assert.equal(resumed.thread.turns[0].items[0].aggregatedOutput, said(some));
  assert.deepEqual((await ask(2, 'thread/read')).thread.turns[1].items, shown);
  assert.deepEqual((await ask(3, 'thread/turns/list')).data[0].items, shown);
  assert.deepEqual(thread, before, 'the thread as app-server gave it');
  const live = { method: 'item/completed', params: { threadId: 'run-thread', turnId: 'b', item: items[1] } };
  hub.notify(live);
  assert.deepEqual(got.at(-1), live, 'a live one is whole');
});

/** A `wait` tool whose call runs until its drive is halted. `ran`: its runs; `inCall` resolves once one runs. */
function waitTool() {
  let running;
  const inCall = new Promise((resolve) => (running = resolve));
  const ran = [];
  const call = (args, { signal }) => {
    ran.push(args);
    running();
    return new Promise((_, reject) => signal.addEventListener('abort', () => reject(new Error('cut')), { once: true }));
  };
  return { tool: { name: 'wait', description: 'Wait.', inputSchema: { type: 'object', properties: {} }, replay: 'never', call }, ran, inCall };
}

/** A turn with a call running, stopped from the terminal as a host that holds the run stops it: the turn left open, its
 *  unstarted calls answered; with `settle`, ended. */
async function stoppedFromTerminal(t, { settle = false } = {}) {
  const wait = waitTool();
  const s = await attachedSession(t, { tools: [wait.tool], script: ['call wait {}', 'after the stop'] });
  const interrupt = async () => {
    await s.session.interrupt();
    if (s.session.state === 'open_turn') await (settle ? s.session.settleOpenTurn() : s.session.stopCalls());
  };
  const door = { submit: s.door.submit, interrupt };
  const tui = client(s.session, door);
  await tui.ask('thread/resume', {});
  const started = await tui.ask('turn/start', { input: [{ type: 'text', text: 'go' }] });
  await wait.inCall;
  assert.deepEqual((await tui.ask('turn/interrupt', { threadId: 'x', turnId: started.result.turn.id })).result, {});
  assert.equal((await s.session.turnEnd()).status, 'interrupted');
  return { s, tui, door, ran: wait.ran };
}

const STOPPED_WORDS = /the turn was stopped: the next message goes on/;

test('a turn stopped from the terminal and left open: what the terminal asks next is refused at once, in words that say so', { timeout: 60_000 }, async (t) => {
  const { s, tui, door } = await stoppedFromTerminal(t);
  assert.equal(s.session.state, 'open_turn');
  const asked = Date.now();
  const listed = await tui.ask('thread/list', {});
  assert.match(listed.error?.message ?? JSON.stringify(listed), STOPPED_WORDS);
  // A terminal that attaches again is told the same.
  const again = client(s.session, door);
  assert.match((await again.ask('thread/resume', {})).error?.message ?? '', STOPPED_WORDS);
  assert.ok(Date.now() - asked < 10_000, `refused at once, not after the 20 s link wait: ${Date.now() - asked} ms`);
  again.close();
  tui.close();
});

for (const from of ['the terminal', 'the console']) test(`the next message after a stop, from ${from}: the turn runs, the terminal hears it, and the stopped call is not run again`, { timeout: 60_000 }, async (t) => {
  const { s, tui, ran } = await stoppedFromTerminal(t);
  const heard = () => tui.got.filter((m) => m.method === 'turn/completed' && m.params.turn.status === 'completed');
  if (from === 'the terminal') {
    const next = await tui.ask('turn/start', { input: [{ type: 'text', text: 'next' }] });
    assert.ok(next.result?.turn?.id, JSON.stringify(next));
  } else {
    // Asked while the message is on its way: it waits for that turn's drive, never refused.
    const sent = s.session.send('next');
    const listed = await tui.ask('thread/list', {});
    assert.equal(listed.result?.data.length, 1, JSON.stringify(listed));
    await sent;
  }
  assert.equal((await s.session.turnEnd()).status, 'completed');
  await until(() => heard().length === 1);
  assert.equal((await tui.ask('thread/list', {})).result?.data.length, 1);
  assert.equal(ran.length, 1);
  tui.close();
});

test("a person's command recorded after a stop waits for the next message's drive: only the terminal's requests are refused", { timeout: 60_000 }, async (t) => {
  const { s, tui } = await stoppedFromTerminal(t);
  let failed;
  const recorded = s.session.record('<user_shell_command>\n<command>\nls\n</command>\n</user_shell_command>').catch((error) => (failed = error));
  assert.match((await tui.ask('thread/list', {})).error?.message ?? '', STOPPED_WORDS);
  assert.equal(failed, undefined, String(failed));
  await s.session.send('next');
  await recorded;
  assert.equal(failed, undefined, String(failed));
  assert.equal((await s.session.turnEnd()).status, 'completed');
  tui.close();
});

for (const [how, fails] of [['is answered by its turn\'s drive', false], ['is refused at once when the door refuses the message', true]]) test(`a request sent right behind the person's next message, still on its way through the door, ${how}`, { timeout: 60_000 }, async (t) => {
  const { s, tui, door } = await stoppedFromTerminal(t);
  const { submit } = door;
  let arrive;
  const way = new Promise((resolve) => (arrive = resolve));
  door.submit = async (text, id) => {
    await way;
    if (fails) throw new Error('not queued');
    return submit(text, id);
  };
  const started = tui.ask('turn/start', { input: [{ type: 'text', text: 'next' }] });
  let listed;
  const list = tui.ask('thread/list', {}).then((one) => (listed = one));
  await new Promise((r) => setTimeout(r, 500));
  assert.equal(listed, undefined, JSON.stringify(listed));
  const arrived = Date.now();
  arrive();
  await list;
  if (fails) {
    assert.match((await started).error?.message ?? '', /not queued/);
    assert.match(listed.error?.message ?? JSON.stringify(listed), STOPPED_WORDS);
    assert.ok(Date.now() - arrived < 10_000, `refused at once, not after the 20 s link wait: ${Date.now() - arrived} ms`);
  } else {
    assert.equal(listed.result?.data.length, 1, JSON.stringify(listed));
    assert.ok((await started).result?.turn?.id);
    assert.equal((await s.session.turnEnd()).status, 'completed');
  }
  tui.close();
});

// Neither is a person's stop: the host recovers the turn by itself, so the terminal waits for it.
for (const [how, cut] of [
  ['a lost runner', async (s) => {
    s.stop.abort();
    await s.session.turnEnd();
    await s.session.close();
    return s.reopen();
  }],
  ["the host's own cut", async (s) => {
    await s.session.interrupt();
    return s.session;
  }],
]) test(`a turn left open by ${how}: a terminal that waits is answered once the host recovers it, not refused`, { timeout: 60_000 }, async (t) => {
  const wait = waitTool();
  const s = await attachedSession(t, { tools: [wait.tool], script: ['call wait {}', 'recovered'] });
  await s.session.send('go');
  await wait.inCall;
  const session = await cut(s);
  assert.equal(session.state, 'open_turn');
  const tui = client(session, s.door);
  let answer;
  const read = tui.ask('thread/read', {}).then((one) => (answer = one));
  await new Promise((r) => setTimeout(r, 500));
  assert.equal(answer, undefined, JSON.stringify(answer));
  await session.recover();
  assert.ok((await read).result?.thread?.id, JSON.stringify(answer));
  assert.equal((await session.turnEnd()).status, 'completed');
  assert.equal(wait.ran.length, 1);
  tui.close();
});

test('a stopped turn that was settled: the terminal gets its drive and its answer', { timeout: 60_000 }, async (t) => {
  const { s, tui } = await stoppedFromTerminal(t, { settle: true });
  assert.equal(s.session.state, 'idle');
  const listed = await tui.ask('thread/list', {});
  assert.equal(listed.result?.data.length, 1, JSON.stringify(listed));
  tui.close();
});

// A question to the person: the run ends Codex's turn itself once it is out, so app-server says the turn was interrupted.
// The shapes below are the pinned Codex's: its turn/completed carries no items, and a summary view leaves tool calls out.
const askCall = (id, args = { question: 'Which colour?' }, more = {}) => ({ type: 'dynamicToolCall', id, namespace: null, tool: 'ask_person', arguments: args, status: 'completed', contentItems: [{ type: 'inputText', text: 'Asked the person.' }], success: true, ...more });
const userSaid = (id, text) => ({ type: 'userMessage', id, content: [{ type: 'text', text }] });
const agentSaid = (id, text) => ({ type: 'agentMessage', id, text });

/** A client on a hub whose app-server holds `turns` (each `{ id, status, items }`). */
async function askedHub(turns) {
  const full = () => structuredClone(turns).map((turn) => ({ error: null, ...turn, itemsView: 'full' }));
  const summary = () => full().map((turn) => ({ ...turn, itemsView: 'summary', items: turn.items.filter((item) => item.type !== 'dynamicToolCall') }));
  const hub = new CodexAttachHub({ asked: (args) => (typeof args?.question === 'string' ? `Q: ${args.question}` : undefined) });
  hub.link({
    init: {},
    threadId: 'th',
    request: async (method, params) => {
      if (method === 'thread/resume') return { thread: { id: 'th', turns: full() }, initialTurnsPage: { data: summary() } };
      if (method === 'thread/read') return { thread: { id: 'th', turns: full() } };
      if (method === 'thread/turns/list') return { data: params.itemsView === 'full' ? full() : summary() };
      const items = turns.filter((turn) => !params.turnId || turn.id === params.turnId).flatMap((turn) => turn.items.map((item) => ({ turnId: turn.id, item: structuredClone(item) })));
      return { data: params.sortDirection === 'desc' ? items.reverse().slice(0, params.limit) : items };
    },
  });
  const tui = client({ attach: (one, door) => hub.join(one, door) }, {});
  await tui.ask('thread/resume', {});
  return { hub, tui };
}

/** A turn as app-server says it live; what the client is told of its end. */
function liveStatus({ hub, tui }, { id, status, items }) {
  hub.notify({ method: 'turn/started', params: { threadId: 'th', turn: { id, status: 'inProgress', items: [] } } });
  for (const item of items) {
    hub.notify({ method: 'item/started', params: { threadId: 'th', turnId: id, item: item.type === 'dynamicToolCall' ? { ...item, status: 'inProgress', success: null } : item } });
    hub.notify({ method: 'item/completed', params: { threadId: 'th', turnId: id, item } });
  }
  hub.notify({ method: 'turn/completed', params: { threadId: 'th', turn: { id, status, items: [], itemsView: 'notLoaded' } } });
  return tui.got.findLast((m) => m.method === 'turn/completed').params.turn.status;
}

const askedTurn = { id: 'tu-1', status: 'interrupted', items: [userSaid('u1', 'go'), askCall('c1')] };

test('a turn that ends with a question to the person is told as completed, live, and its question is not said a second time', async () => {
  const s = await askedHub([]);
  assert.equal(liveStatus(s, askedTurn), 'completed');
  assert.ok(!s.tui.got.some((m) => JSON.stringify(m).includes('Q: Which colour?')), "the terminal's own line says the live question");
});

test('a client that joins after the answer reads the turn completed and the question before the answer', async () => {
  const s = await askedHub([askedTurn, { id: 'tu-2', status: 'completed', items: [userSaid('u2', 'blue'), agentSaid('a2', 'Blue it is.')] }]);
  const said = (turns) => turns.flatMap((turn) => turn.items.map((item) => item.text ?? item.content?.[0]?.text ?? item.type));
  const resumed = (await s.tui.ask('thread/resume', {})).result;
  const read = (await s.tui.ask('thread/read', { includeTurns: true })).result;
  const listed = (await s.tui.ask('thread/turns/list', { itemsView: 'full' })).result;
  for (const turns of [resumed.thread.turns, read.thread.turns, listed.data]) {
    assert.deepEqual(turns.map((turn) => turn.status), ['completed', 'completed']);
    assert.deepEqual(said(turns), ['go', 'Q: Which colour?', 'blue', 'Blue it is.']);
    assert.equal(turns[0].items[1].type, 'agentMessage');
  }
  // A summary view holds no tool call: the hub reads the turn's last item.
  for (const turns of [resumed.initialTurnsPage.data, (await s.tui.ask('thread/turns/list', {})).result.data]) {
    assert.deepEqual(turns.map((turn) => turn.status), ['completed', 'completed']);
    assert.deepEqual(said(turns), ['go', 'Q: Which colour?', 'blue', 'Blue it is.']);
  }
  const items = (await s.tui.ask('thread/items/list', {})).result.data;
  assert.deepEqual(said([{ items: items.map((one) => one.item) }]), ['go', 'Q: Which colour?', 'blue', 'Blue it is.']);
});

for (const [name, turn] of [
  ['a turn a person stopped', { id: 'tu-s', status: 'interrupted', items: [userSaid('u', 'go'), agentSaid('a', 'Working.')] }],
  ['a turn stopped after it asked and was answered', { id: 'tu-a', status: 'interrupted', items: [userSaid('u', 'go'), askCall('c'), userSaid('u2', 'blue'), agentSaid('a', 'Working.')] }],
  ['a turn stopped with its question refused', { id: 'tu-r', status: 'interrupted', items: [userSaid('u', 'go'), askCall('c', undefined, { status: 'failed', success: false })] }],
  ['a failed turn', { id: 'tu-f', status: 'failed', items: [userSaid('u', 'go'), askCall('c')] }],
]) test(`${name} is told as it was, live and read back`, async () => {
  const s = await askedHub([turn]);
  assert.equal(liveStatus(s, turn), turn.status);
  for (const params of [{ itemsView: 'full' }, {}]) assert.equal((await s.tui.ask('thread/turns/list', params)).result.data[0].status, turn.status);
  assert.equal((await s.tui.ask('thread/read', {})).result.thread.turns[0].status, turn.status);
});

test('an ask_person call whose arguments cannot be read stays as it is', async () => {
  const call = askCall('c1', { prompt: ['another shape'] });
  const s = await askedHub([{ id: 'tu-1', status: 'interrupted', items: [call] }]);
  assert.deepEqual((await s.tui.ask('thread/read', {})).result.thread.turns[0].items, [call]);
});

const QUESTION = { type: 'dynamicToolCall', id: 'call_ask', tool: 'ask_person', arguments: { question: 'Which colour?' }, status: 'completed', success: true };
const LATER = { type: 'dynamicToolCall', id: 'call_run', tool: 'run', arguments: {}, status: 'completed', success: true };

/** A hub with a drive linked, whose thread reads back one interrupted turn `t1` of a question and a later call. */
function questionHub(kept = [], status = 'interrupted', answer = undefined) {
  const hub = new CodexAttachHub({ asked: (args) => args.question, questionTurns: () => kept });
  const turn = { id: 't1', status, itemsView: 'full', items: [QUESTION, LATER] };
  hub.link({ init: {}, threadId: 'run-thread', keepQuestionTurn: async (record) => void kept.push(record), children: () => new Map([['child-thread', false]]), request: async (method, params) => (await answer?.(method, params)) ?? ({ thread: { id: 'run-thread', turns: [turn] } }) });
  const join = async () => {
    const got = [];
    const attached = hub.join({ send: (message) => got.push(message) }, { submit: async () => {}, interrupt: async () => {} });
    let next = 0;
    const ask = async (method, params = {}) => {
      const id = ++next;
      attached.receive({ id, method, params });
      for (;;) {
        const answer = got.find((message) => message.id === id);
        if (answer) return answer.result;
        await new Promise((resolve) => setImmediate(resolve));
      }
    };
    await ask('thread/resume');
    return { ask, told: () => got.filter((m) => m.method === 'item/completed' && m.params.item.agentrunAsked), ended: () => got.filter((m) => m.method === 'turn/completed').map((m) => m.params.turn.status) };
  };
  const notify = (method, params) => hub.notify({ method, params: { threadId: 'run-thread', ...params } });
  const asksAndRuns = () => {
    notify('turn/started', { turn: { id: 't1' } });
    for (const item of [QUESTION, LATER]) for (const method of ['item/started', 'item/completed']) notify(method, { turnId: 't1', item });
  };
  const interrupted = () => notify('turn/completed', { turn: { id: 't1', status: 'interrupted' } });
  return { hub, join, asksAndRuns, interrupted, kept };
}

test('a held question is told once, to the clients that heard its turn end and have not read the thread since', async () => {
  const q = questionHub();
  const stays = await q.join();
  const reads = await q.join();
  q.asksAndRuns();
  await q.hub.cutAtQuestion();
  q.interrupted();
  await reads.ask('thread/read');
  const joins = await q.join();
  q.hub.questionHeld();
  q.hub.questionHeld();
  assert.deepEqual([stays, reads, joins].map((one) => one.told().length), [1, 0, 0]);
  assert.deepEqual(stays.told()[0].params.item.text, 'Which colour?');
  assert.deepEqual(stays.ended(), ['completed']);
});

test("a cut turn reads completed to a later hub from the run's log; a stopped one reads interrupted", async () => {
  for (const [end, status] of [['cutAtQuestion', 'completed'], ['stopping', 'interrupted']]) {
    const q = questionHub();
    const live = await q.join();
    q.asksAndRuns();
    await q.hub[end]();
    // A stop writes nothing beside itself: the halted drive takes it, once, for its last write.
    assert.deepEqual(q.kept, end === 'stopping' ? [] : [{ turn: 't1' }]);
    const stopped = q.hub.stoppedTurn();
    assert.deepEqual(stopped, end === 'stopping' ? { turn: 't1', stopped: true } : undefined);
    assert.equal(q.hub.stoppedTurn(), undefined);
    if (stopped) q.kept.push(stopped);
    q.interrupted();
    assert.deepEqual(live.ended(), [status], end);
    const later = await questionHub(q.kept).join();
    assert.equal((await later.ask('thread/read')).thread.turns[0].status, status, end);
  }
});

test('a cut turn a later app-server reads back as still in progress reads completed', async () => {
  const later = await questionHub([{ turn: 't1' }], 'inProgress').join();
  assert.equal((await later.ask('thread/read')).thread.turns[0].status, 'completed');
});

const bashStart = {
  type: 'dynamicToolCall', id: 'cmd', namespace: null, tool: 'bash', arguments: { command: 'printf hello' },
  status: 'inProgress', contentItems: null, success: null, durationMs: null, startedAtMs: 20, completedAtMs: null,
};
const bashDone = {
  ...bashStart, status: 'completed', contentItems: [{ type: 'inputText', text: 'hello' }],
  success: true, durationMs: 30, completedAtMs: 50,
};
const commandStart = {
  type: 'commandExecution', id: 'cmd', command: 'printf hello', source: 'agent', cwd: '/workspace',
  pluginId: null, scriptPath: null, processId: null, commandActions: [{ type: 'unknown', command: 'printf hello' }],
  status: 'inProgress', aggregatedOutput: null, exitCode: null, durationMs: null, startedAtMs: 20, completedAtMs: null,
};
const commandDone = { ...commandStart, status: 'completed', aggregatedOutput: 'hello', durationMs: 30, completedAtMs: 50 };

test('a joined terminal sees the command before bash answers and its output when it ends', async () => {
  const { hub, tui } = await askedHub([]);
  for (const [method, item, expected] of [['item/started', bashStart, commandStart], ['item/completed', bashDone, commandDone]]) {
    const params = { threadId: 'th', turnId: 'tu', item };
    hub.notify({ method, params });
    assert.deepEqual(tui.got.at(-1), { method, params: { ...params, item: expected } });
    assert.equal(item.type, 'dynamicToolCall');
  }
});

test('a failed bash reports the exit code from its final diagnostic and keeps the output', async () => {
  const { hub, tui } = await askedHub([]);
  const text = 'hello\n\nCommand exited with code 7';
  const item = { ...bashDone, status: 'failed', success: false, contentItems: [{ type: 'inputText', text }] };
  hub.notify({ method: 'item/completed', params: { threadId: 'th', turnId: 'tu', item } });
  assert.deepEqual(tui.got.at(-1).params.item, { ...commandDone, status: 'failed', exitCode: 7, aggregatedOutput: text });
});

test('a later terminal reads the same command on every page and long bash output stays bounded', async () => {
  const long = 'x'.repeat(THREAD_OUTPUT_MAX);
  const items = [bashDone, { ...bashDone, id: 'long', contentItems: [{ type: 'inputText', text: long }] }];
  const { tui } = await askedHub([{ id: 'tu', status: 'completed', items }]);
  for (const method of ['thread/resume', 'thread/read', 'thread/turns/list', 'thread/items/list']) {
    const { result } = await tui.ask(method, { includeTurns: true, itemsView: 'full' });
    const page = method === 'thread/items/list' ? result.data.map((entry) => entry.item) : (result.thread?.turns ?? result.data)[0].items;
    assert.deepEqual(page[0], commandDone);
    assert.equal(page[1].aggregatedOutput, `[${long.length + 2} characters, not shown again here: read them in the console]`);
  }
});

test('other tools and unreadable bash calls stay dynamic live and on readback', async () => {
  const items = [{ tool: 'read' }, { namespace: 'other' }, { arguments: {} }, { arguments: { command: 3 } },
    { contentItems: [{ type: 'inputImage', imageUrl: 'image' }] }].map((fields, n) => ({ ...bashDone, id: String(n), ...fields }));
  const { hub, tui } = await askedHub([{ id: 'tu', status: 'completed', items }]);
  for (const item of items) {
    hub.notify({ method: 'item/completed', params: { threadId: 'th', turnId: 'tu', item } });
    assert.deepEqual(tui.got.at(-1).params.item, item);
  }
  assert.deepEqual((await tui.ask('thread/read', { includeTurns: true })).result.thread.turns[0].items, items);
});

/** A client that heard the turn end at its question, then `reads` before the session is held on it: what it is told live. */
async function readThenHeld(answer, reads) {
  const q = questionHub([], 'interrupted', answer);
  const tui = await q.join();
  q.asksAndRuns();
  await q.hub.cutAtQuestion();
  q.interrupted();
  await reads(tui);
  q.hub.questionHeld();
  return tui.told().length;
}

for (const [name, method, params, answered] of [
  ['resumes with its turns left out', 'thread/resume', { excludeTurns: true }, { thread: { id: 'run-thread', turns: [] } }],
  ['pages through older items', 'thread/items/list', { cursor: 'older' }, { data: [] }],
  ["reads a sub-agent's thread", 'thread/read', { threadId: 'child-thread' }, undefined],
  ['is refused its read', 'thread/turns/list', {}, new Error('no drive')],
])
  test(`a client that ${name} still hears the held question live`, async () => {
    let now = false;
    const answer = async () => {
      if (now && answered instanceof Error) throw answered;
      return now ? answered : undefined;
    };
    assert.equal(await readThenHeld(answer, async (tui) => ((now = true), tui.ask(method, params))), 1);
  });

test('a client that resumes with its turns between the end and the hold has the question from that read alone', async () => {
  assert.equal(await readThenHeld(undefined, (tui) => tui.ask('thread/resume')), 0);
});

for (const [name, method, params] of [['read', 'thread/items/list', {}], ['resume of a client not yet on the thread', 'thread/resume', { excludeTurns: true }]])
  test(`the session is held while a ${name} is still unanswered: its client hears the question`, async () => {
    let release;
    let hold = false;
    const q = questionHub([], 'interrupted', async () => {
      if (hold) await new Promise((resolve) => (release = resolve));
      return hold ? { data: [] } : undefined;
    });
    const tui = await q.join();
    q.asksAndRuns();
    await q.hub.cutAtQuestion();
    q.interrupted();
    // A resume is kept for only while its client is off the thread.
    if (method === 'thread/resume') await tui.ask('thread/unsubscribe');
    hold = true;
    const asked = tui.ask(method, params);
    while (!release) await new Promise((resolve) => setImmediate(resolve));
    q.hub.questionHeld();
    release();
    await asked;
    assert.equal(tui.told().length, 1);
  });
