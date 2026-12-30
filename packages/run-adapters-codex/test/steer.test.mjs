// A person's message mid-turn on a Codex session (AdapterSession.steer, adapter.ts): written to the session's log as a
// steer, placed by the turn in flight once its tool call is in, and sent Codex as `turn/steer` before the call's result
// goes back, so the step after the call has it. On the stand-in app-server (fake-app-server.mjs), with its model requests
// through the session's real proxy; the code-mode row on the pinned binary (skipped without it, as code-mode-wiring's).
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { env } from 'node:process';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { foldSession, openDrive } from '@parcha/agentrun-kernel/kernel';
import { placeSubmissions, recoveryNote, transcriptOf } from '@parcha/agentrun-kernel/process';
import { memorySessionStore } from '@parcha/agentrun-kernel/testing';
import { codexAdapter } from '@parcha/agentrun-harness-codex';
import { findCodex } from '../dist/binary.js';
import { verifyCodexBinary } from '../dist/verify.js';

process.env.AGENTRUN_CODEX_STANDIN = '1';
process.env.AGENTRUN_MODEL_PROXY_PEER_CHECK = 'off';
const FAKE = fileURLToPath(new URL('./fake-app-server.mjs', import.meta.url));
const ROOT = mkdtempSync(join(tmpdir(), 'agentrun-codex-steer-'));
after(() => rmSync(ROOT, { recursive: true, force: true }));
let n = 0;
const until = async (ok, what, ms = 20_000) => {
  for (const end = Date.now() + ms; !(await ok()); ) {
    assert.ok(Date.now() < end, `not within ${ms} ms: ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
};

/** A session on the stand-in whose turns follow `script`; `booked`: each model request the session's hooks admitted;
 *  `refused`: the requests, by number, the provider answers with an error Codex does not try again. */
async function session(script, tools, standInEnv = {}, answer = Promise.resolve(), refused = []) {
  const dir = mkdtempSync(join(ROOT, `s${n++}-`));
  const file = join(dir, 'script.json');
  writeFileSync(file, JSON.stringify(script));
  const methods = join(dir, 'methods');
  const requests = [];
  const fetch = async (_url, init) => {
    const nth = requests.push(JSON.parse(init.body));
    await answer;
    if (refused.includes(nth)) return new Response('{"error":{"type":"invalid_request_error","message":"refused by the test"}}', { status: 400, headers: { 'content-type': 'application/json' } });
    const events = [{ delta: 'ok' }, { delta: '', type: 'response.completed', response: { usage: { input_tokens: 12, output_tokens: 3 } } }];
    return new Response(`${events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join('')}data: [DONE]\n\n`, { status: 200, headers: { 'content-type': 'text/event-stream' } });
  };
  const codex = codexAdapter({
    model: 'luna-test',
    provider: { origin: 'https://provider.invalid', credential: () => 'k' },
    sessionsDir: join(dir, 'sessions'),
    standIn: { command: process.execPath, args: [FAKE], env: { FAKE_CODEX_MODEL: 'remote', FAKE_CODEX_SCRIPT: file, FAKE_CODEX_LOG: methods, ...standInEnv } },
    fetch,
  });
  const spec = { key: 'k', label: 'k', system: [], tools, context: 'fresh' };
  const store = memorySessionStore();
  const booked = [];
  const events = [];
  const answered = [];
  const models = { beforeRequest: async (request) => void booked.push(request), afterRequest: async (request) => void answered.push(request) };
  const open = async () => codex.open(spec, { store, writer: await store.open('k'), models, signal: new AbortController().signal, onEvent: (e) => events.push(e) });
  const folded = async () => foldSession('k', await store.read('k'));
  const sent = () => (existsSync(methods) ? readFileSync(methods, 'utf8').split('\n') : []);
  return { codex, spec, open, folded, sent, requests, models, booked, answered, events, store, dir };
}

/** A tool that waits for the test to let it go (`release`), saying when it started (`started`). */
function waiting() {
  let started;
  const begun = new Promise((resolve) => { started = resolve; });
  let release;
  const released = new Promise((resolve) => { release = resolve; });
  const tool = { name: 'wait', description: 'Wait.', inputSchema: { type: 'object' }, replay: 'safe', call: async (_args, { signal }) => {
    started();
    await Promise.race([released, new Promise((_, reject) => signal.addEventListener('abort', () => reject(new Error('cut')), { once: true }))]);
    return { text: 'waited' };
  } };
  return { tool, begun, release };
}

/** Every line of the Codex rollouts under a session's folder (`dir`), parsed. */
const rolloutLines = (dir) => readdirSync(dir, { recursive: true }).filter((name) => /rollout-.*\.jsonl$/.test(String(name))).flatMap((name) => readFileSync(join(dir, String(name)), 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line)));

/** The session's turn records and the steer's placements. */
const turnsOf = (state) => transcriptOf(state).filter((r) => r.data?.type === 'turn');

test('a steer mid-turn lands after the tool call in flight, in the same turn: journaled as a steer, sent Codex before the result, said taken, one turn, every request through the session\'s hooks', { timeout: 60_000 }, async () => {
  const { tool, begun, release } = waiting();
  const s = await session(['call wait {}'], [tool]);
  const a = await s.open();
  await a.send('go');
  await begun;
  await a.steer('check the totals', 'steer-1');
  assert.ok(!(await s.folded()).placed.has('steer-1'), 'written, not placed, while the call runs: placed once it is in');
  release();
  assert.equal((await a.turnEnd()).status, 'completed');
  const state = await s.folded();
  assert.deepEqual(state.submissions.map((x) => [x.kind, x.text]), [['prompt', 'go'], ['steer', 'check the totals']]);
  assert.ok(state.placed.has('steer-1'), 'placed');
  assert.equal(turnsOf(state).length, 1, 'one turn: no turn of its own');
  const methods = s.sent();
  // Codex has the steer before the call's result: turn/steer, then the answer to the tool call (the turn's first answer to
  // a request of Codex's), so the step after the call reads it.
  const steerAt = methods.indexOf('turn/steer');
  const resultAt = methods.indexOf('response', methods.indexOf('turn/start'));
  assert.ok(steerAt > methods.indexOf('turn/start') && steerAt !== -1 && steerAt < resultAt, `sent as turn/steer before the call's result: ${methods.join(',')}`);
  assert.equal(methods.filter((m) => m === 'turn/start').length, 1);
  // The stand-in's answer after the call says what was steered in, so the step after the call had it.
  assert.ok(s.events.some((e) => e.type === 'text' && /steered: check the totals/.test(e.delta ?? '')) || JSON.stringify(s.requests).includes('check the totals'), 'the step after the call had the steer');
  assert.deepEqual(s.events.filter((e) => e.type === 'message_taken').map((e) => e.ids), [['steer-1']], 'said taken once');
  assert.equal(s.booked.length, s.requests.length, 'every model request went through the session\'s hooks (its cap)');
  // The same id again (a runner lost after the steer was written hands the row on again) writes nothing.
  await a.steer('check the totals', 'steer-1');
  assert.equal((await s.folded()).submissions.filter((x) => x.id === 'steer-1').length, 1);
  await a.close();
});

test('a steer Codex refuses mid-turn (turn/steer answered with an error) is carried into a Codex turn of its own in the same session turn: two turn/starts, the steer once under its own id, said taken once, every model request admitted and booked through the session\'s hooks', { timeout: 60_000 }, async () => {
  const { tool, begun, release } = waiting();
  const s = await session(['call wait {}', 'answer after the carry'], [tool], { FAKE_CODEX_STEER: 'reject' });
  const a = await s.open();
  await a.send('go');
  await begun;
  await a.steer('check the totals', 'steer-1');
  release();
  assert.equal((await a.turnEnd()).status, 'completed');
  const state = await s.folded();
  assert.deepEqual(state.submissions.map((x) => [x.kind, x.id === 'steer-1' ? x.id : undefined, x.text]), [['prompt', undefined, 'go'], ['steer', 'steer-1', 'check the totals']], 'the steer once, under its own id');
  assert.ok(state.placed.has('steer-1'), 'placed');
  assert.equal(turnsOf(state).length, 1, 'one session turn');
  const methods = s.sent();
  assert.equal(methods.filter((m) => m === 'turn/steer').length, 1, 'turn/steer sent once, and refused');
  assert.equal(methods.filter((m) => m === 'turn/start').length, 2, `the refused steer carried into a Codex turn of its own: ${methods.join(',')}`);
  // Codex's rollout holds the carried steer once, as the user's message of the second turn, under the steer's own id.
  const said = rolloutLines(s.dir).map((line) => line.payload?.item).filter((item) => item?.type === 'UserMessage' && JSON.stringify(item.content).includes('check the totals'));
  assert.deepEqual(said.map((item) => item.client_id), ['steer-1'], `the carried steer in Codex's rollout once, under its own id: ${JSON.stringify(said)}`);
  assert.deepEqual(s.events.filter((e) => e.type === 'message_taken').map((e) => e.ids), [['steer-1']], 'said taken once');
  assert.ok(s.requests.length > 0);
  assert.deepEqual([s.booked.length, s.answered.length], [s.requests.length, s.requests.length], 'every request that reached the gateway was admitted and booked by the session\'s hooks');
  await a.close();
});

// Codex takes the steer, its request fails, and it records the steer as the turn ends: on the thread, in no request.
for (const [said, steers, refused, requests, end] of [
  ['one message', ['check the totals'], [1], 2, 'completed'],
  ['two messages', ['check the totals', 'and the dates'], [1], 2, 'completed'],
  ['one message, and the next request fails too', ['check the totals'], [1, 2], 2, 'failed'],
]) test(`a steer Codex records as its turn fails is asked in one more Codex turn of the same session turn, with its words once: ${said}`, { timeout: 60_000 }, async () => {
  let answer;
  const s = await session(['', '', ''], [], { FAKE_CODEX_MODEL: 'responses', FAKE_CODEX_STEER: 'late' }, new Promise((resolve) => (answer = resolve)), refused);
  const a = await s.open();
  await a.send('go');
  await until(() => s.requests.length === 1, 'the first request');
  for (const [i, words] of steers.entries()) await a.steer(words, `steer-${i}`);
  await until(() => s.sent().filter((m) => m === 'turn/steer').length === steers.length, 'Codex has the steers');
  answer();
  assert.equal((await a.turnEnd()).status, end);
  assert.equal(s.requests.length, requests, 'one more request, and no other');
  const times = (text, words) => text.split(words).length - 1;
  for (const words of steers) assert.deepEqual(s.requests.map((body) => times(JSON.stringify(body.input), words)), [0, 1], `in the next request once: ${words}`);
  assert.equal(turnsOf(await s.folded()).length, 1, 'one session turn');
  assert.deepEqual(s.events.filter((e) => e.type === 'message_taken').flatMap((e) => e.ids), steers.map((_, i) => `steer-${i}`), 'each said taken once');
  assert.deepEqual([s.booked.length, s.answered.length], [requests, requests], 'each request admitted and booked');
  await a.close();
});

test('a steer that comes while the turn\'s last request is out is in one more request of the same turn', { timeout: 60_000 }, async () => {
  let answer;
  const s = await session(['', '', ''], [], { FAKE_CODEX_MODEL: 'responses' }, new Promise((resolve) => (answer = resolve)));
  const a = await s.open();
  await a.send('go');
  await until(() => s.requests.length === 1, 'the first request');
  await a.steer('check the totals', 'steer-1');
  await until(() => s.events.some((e) => e.type === 'message_taken'), 'the steer said taken');
  answer();
  assert.equal((await a.turnEnd()).status, 'completed');
  assert.deepEqual(s.requests.map((body) => JSON.stringify(body.input).split('check the totals').length - 1), [0, 1]);
  assert.equal(s.sent().filter((m) => m === 'turn/start').length, 1, 'one Codex turn');
  assert.equal(turnsOf(await s.folded()).length, 1, 'one session turn');
  await a.close();
});

for (const [mode, lost] of [['lost', true], ['late', false]]) test(`after a failed turn, a steer Codex ${lost ? 'took and never recorded' : 'recorded'} is ${lost ? '' : 'not '}said lost`, { timeout: 60_000 }, async () => {
  let answer;
  const s = await session(['', '', ''], [], { FAKE_CODEX_MODEL: 'responses', FAKE_CODEX_STEER: mode }, new Promise((resolve) => (answer = resolve)), [1, 2]);
  const a = await s.open();
  await a.send('go');
  await until(() => s.requests.length === 1, 'the first request');
  await a.steer('check the totals', 'steer-1');
  await until(() => s.sent().includes('turn/steer'), 'Codex has the steer');
  assert.equal(await a.lost('steer-1'), false, 'not while the turn runs');
  answer();
  assert.equal((await a.turnEnd()).status, 'failed');
  assert.equal(await a.lost('steer-1'), lost);
  assert.equal(await a.lost('never-placed'), false);
  await a.close();
});

test('a steer that comes after the turn\'s inbox read empty and before its drive ends is a turn of its own, tracked, never left pending', { timeout: 60_000 }, async () => {
  // The stand-in lingers once its stdin closes (the drive is past its inbox and waiting on app-server's exit).
  const s = await session(['say done', 'say the steer'], [], { FAKE_CODEX_LINGER: '1' });
  const a = await s.open();
  await a.send('go');
  await until(() => s.sent().includes('stdin closed'), 'the drive past its inbox');
  assert.equal(a.state, 'idle', 'still in its turn: the session reads idle, never open_turn');
  await a.steer('one more thing', 'steer-2');
  await a.turnEnd();
  // The first turn's end, then the steer's own turn, which the session tracks.
  await until(async () => turnsOf(await s.folded()).length === 2, 'the steer\'s own turn ended');
  const state = await s.folded();
  assert.ok(state.placed.has('steer-2'), 'placed');
  assert.equal(state.submissions.filter((x) => x.id === 'steer-2').length, 1);
  assert.deepEqual(pendingIds(state), [], 'nothing left pending');
  await a.close();
});

const pendingIds = (state) => state.submissions.filter((x) => x.kind !== 'withdraw' && !state.placed.has(x.id) && !state.withdrawn.has(x.id)).map((x) => x.id);

test('a steer that comes during a stop waits for its end; it and one written before the stop, neither placed, are dropped by the settle, never carried into the next message', { timeout: 60_000 }, async () => {
  const { tool, begun } = waiting();
  const s = await session(['call wait {}', 'say after'], [tool]);
  const a = await s.open();
  await a.send('go');
  await begun;
  await a.steer('before the stop', 'steer-3');
  const stopping = a.interrupt();
  const during = a.steer('during the stop', 'steer-4');
  await stopping;
  await during;
  await a.turnEnd();
  if (a.state === 'open_turn') await a.settleOpenTurn();
  await a.send('and now?');
  await a.turnEnd();
  const state = await s.folded();
  for (const id of ['steer-3', 'steer-4']) assert.ok(!state.placed.has(id) && state.withdrawn.has(id), `the unplaced ${id} was dropped`);
  const last = state.submissions.filter((x) => state.placed.has(x.id)).at(-1);
  assert.equal(last.text, 'and now?', 'the next message carries no steer');
  await a.close();
});

test('a steer written between turns that a crash left pending reads as no crashed turn: the next process runs it as a turn of its own, with no recovery note', { timeout: 60_000 }, async () => {
  const s = await session(['say done'], []);
  const a = await s.open();
  await a.send('go');
  await a.turnEnd();
  await a.close();
  // A steer in the log, never placed: the runner was lost right after writing it.
  const writer = await s.store.open('k');
  await writer.append([{ kind: 'kernel.submission', data: { id: 'steer-5', kind: 'steer', text: 'a late steer', receivedAt: new Date().toISOString() } }]);
  const before = await s.folded();
  assert.equal(recoveryNote(before), undefined, 'no crashed turn: every turn has its end');
  const b = await s.open();
  assert.equal(b.state, 'open_turn', 'input the session holds, owed a turn');
  const asked = s.requests.length;
  await b.recover();
  assert.equal((await b.turnEnd()).status, 'completed');
  const state = await s.folded();
  assert.ok(state.placed.has('steer-5'));
  const told = JSON.stringify(s.requests.slice(asked));
  assert.ok(told.includes('a late steer'), 'the model had the steer');
  assert.doesNotMatch(told, /\[Recovery\]|interrupted/i, 'told nothing of a crash');
  await b.close();
});

// A runner lost between Codex having a steer and the host's record of it: the steer's row stays untaken until an adapter
// says `message_taken`, so the recovery says it, and sends nothing twice.

/** The user messages of Codex's rollouts that hold `text`, each time they hold it. */
const toldCodex = (dir, text) => rolloutLines(dir).map((line) => line.payload?.item).filter((item) => item?.type === 'UserMessage').flatMap((item) => JSON.stringify(item.content).split(text).slice(1));
const takenBy = (events) => events.filter((e) => e.type === 'message_taken').flatMap((e) => e.ids);

/** A session opened by a process of its own, its events apart; `died` ends it as a process's death does. */
async function lost(s, store = s.store, writer) {
  const died = new AbortController();
  const events = [];
  const session = await s.codex.open(s.spec, { store, writer: writer ?? (await store.open('k')), models: s.models, signal: died.signal, onEvent: (e) => events.push(e) });
  return { session, died, events };
}

/** Its process dead, whatever its turn was doing. */
async function gone(one) {
  one.died.abort(new Error('the process died'));
  await one.session.turnEnd().catch(() => {});
  await one.session.close().catch(() => {});
}

async function recovered(s) {
  const next = await lost(s);
  assert.equal(next.session.state, 'open_turn');
  await next.session.recover();
  assert.equal((await next.session.turnEnd()).status, 'completed');
  await next.session.close();
  return next;
}

test('a steer Codex recorded, its runner lost before the host\'s record: the recovery says it taken, and Codex has it once', { timeout: 60_000 }, async () => {
  const { tool, begun } = waiting();
  let answer;
  const held = new Promise((resolve) => { answer = resolve; });
  // The steer reaches Codex before the turn's tool call, whose intent line (a `never` tool's) flushes the rollout to the log.
  const s = await session(['call wait {}', 'say recovered'], [{ ...tool, replay: 'never' }], {}, held);
  const first = await lost(s);
  await first.session.send('go');
  await until(() => s.requests.length > 0, 'the turn\'s first request');
  await first.session.steer('check the totals', 'steer-1');
  await until(() => toldCodex(s.dir, 'check the totals').length === 1, 'Codex recorded the steer');
  answer();
  await begun;
  assert.match(JSON.stringify(await s.store.read('k')), /client_id\\*":\\*"steer-1/, 'setup: the log\'s copy of the rollout holds it');
  first.died.abort(new Error('the process died'));
  await first.session.turnEnd();
  await first.session.close();
  const next = await recovered(s);
  assert.deepEqual(takenBy(next.events), ['steer-1']);
  assert.equal(toldCodex(s.dir, 'check the totals').length, 1, 'not sent again');
});

/** How often the user messages of Codex's thread say `text`, one message that says it twice counted twice. */
const inThread = (dir, text) => rolloutLines(dir).filter((line) => line.type === 'response_item' && line.payload?.role === 'user')
  .reduce((n, line) => n + JSON.stringify(line.payload.content).split(text).length - 1, 0);

/** A session's log whose process dies once it holds the line of the message `text` and not the next, which names it. */
async function cutAt(s, text) {
  const inner = await s.store.open('k');
  let dead = false;
  let last;
  const writer = { key: inner.key, sync: () => inner.sync(), read: () => inner.read(), append: async (records) => {
    if (dead) throw new Error('the process died');
    const kept = structuredClone(records);
    for (const one of kept) for (const stream of Object.values(one.data?.input?.streams ?? {})) {
      const at = stream.entries.findIndex((entry) => typeof entry.data === 'string' && entry.data.includes('"client_id"') && entry.data.includes(text));
      if (at < 0) continue;
      assert.ok(at > 0 && stream.entries[at - 1].data.includes(text), 'setup: the message is the line before');
      stream.entries.length = at;
      last = one.data.stepId;
    }
    const done = await inner.append(kept);
    // Its write is whole once its end is in.
    if (last && kept.some((one) => one.kind === 'kernel.end' && one.data.stepId === last)) dead = true;
    return done;
  } };
  return { writer, dead: () => dead };
}

/** Every request that left was let out once and settled once, whichever process sent it. */
const eachOnce = (s) => {
  assert.ok(s.requests.length > 0, 'setup: requests were sent');
  assert.deepEqual([s.booked.length, s.answered.length], [s.requests.length, s.requests.length], 'each request booked once');
};

// Codex writes a message and then, on a line of its own, whose it is: a log that ends between the two holds the message.
for (const [how, texts] of [['a steer', ['check the totals']], ['one of two steers', ['check the totals', 'and the dates']], ['one of two steers with the same words', ['check the totals', 'check the totals']]]) test(`${how} in the log's copy of the thread, its runner lost before the line that names it: the recovery does not send it again`, { timeout: 60_000 }, async () => {
  const { tool, begun, release } = waiting();
  const s = await session(['call wait {}', 'say recovered'], [tool]);
  const { writer, dead } = await cutAt(s, texts[0]);
  const first = await lost(s, s.store, writer);
  await first.session.send('go');
  await begun;
  for (const [i, text] of texts.entries()) await first.session.steer(text, `steer-${i + 1}`);
  release();
  await until(dead, 'the log cut at the line');
  await gone(first);
  const next = await recovered(s);
  for (const text of texts) assert.equal(inThread(s.dir, text), texts.filter((one) => one === text).length, `${text}: in the thread as often as it was sent`);
  assert.deepEqual([...new Set(takenBy(next.events))].sort(), texts.map((_, i) => `steer-${i + 1}`), 'each said taken');
  eachOnce(s);
});

test('steers Codex never recorded, one placed in the turn and one not yet: the recovery\'s turn carries each once and says it taken', { timeout: 60_000 }, async () => {
  const s = await session(['say recovered'], []);
  const drive = await openDrive({ writer: await s.store.open('k'), signal: new AbortController().signal });
  await drive.submit({ id: 'p1', kind: 'prompt', text: 'go' });
  await drive.submit({ id: 'steer-1', kind: 'steer', text: 'check the totals' });
  await placeSubmissions(drive, drive.pending());
  await drive.submit({ id: 'steer-2', kind: 'steer', text: 'and the dates' });
  const next = await recovered(s);
  assert.deepEqual(takenBy(next.events).sort(), ['steer-1', 'steer-2']);
  assert.equal(toldCodex(s.dir, 'check the totals').length, 1);
  assert.equal(toldCodex(s.dir, 'and the dates').length, 1);
});

test('a recovery whose own message is in the log\'s copy of the thread, its runner lost before the line that names it: the next recovery does not send its steers again', { timeout: 60_000 }, async () => {
  const s = await session(['say recovered'], []);
  const drive = await openDrive({ writer: await s.store.open('k'), signal: new AbortController().signal });
  await drive.submit({ id: 'p1', kind: 'prompt', text: 'go' });
  await drive.submit({ id: 'steer-1', kind: 'steer', text: 'check the totals' });
  await placeSubmissions(drive, drive.pending());
  await drive.submit({ id: 'steer-2', kind: 'steer', text: 'and the dates' });
  const { writer, dead } = await cutAt(s, 'check the totals');
  const first = await lost(s, s.store, writer);
  first.session.recover().catch(() => {});
  await until(dead, 'the log cut at the line');
  first.died.abort(new Error('the process died'));
  await first.session.turnEnd().catch(() => {});
  await first.session.close().catch(() => {});
  const next = await recovered(s);
  for (const text of ['go', 'check the totals', 'and the dates']) assert.equal(inThread(s.dir, text), 1, `${text}: in the thread once`);
  assert.deepEqual([...new Set(takenBy(next.events))].sort(), ['steer-1', 'steer-2'], 'each said taken');
  eachOnce(s);
});

// The runner of the recovery is lost too, once Codex has the recovery's own message by name: the first message is still there.
test('a message in the log\'s copy of the thread without the line that names it, and two runners lost after it: no recovery sends it again', { timeout: 60_000 }, async () => {
  const { tool, begun, release } = waiting();
  const s = await session(['call wait {}', 'call wait {}', 'say recovered'], [tool]);
  const { writer, dead } = await cutAt(s, 'check the totals');
  const first = await lost(s, s.store, writer);
  await first.session.send('go');
  await begun;
  await first.session.steer('check the totals', 'steer-1');
  release();
  await until(dead, 'the log cut at the line');
  await gone(first);
  // The second's process dies at the append of the turn's end.
  const inner = await s.store.open('k');
  let second;
  second = await lost(s, s.store, { key: inner.key, sync: () => inner.sync(), read: () => inner.read(), append: async (records) => {
    if (second?.died.signal.aborted || JSON.stringify(records).includes('"type":"turn","status"')) {
      second.died.abort(new Error('the process died'));
      throw new Error('the process died');
    }
    return inner.append(records);
  } });
  await second.session.recover();
  await gone(second);
  assert.equal(turnsOf(await s.folded()).length, 0, 'setup: the turn is still open');
  await recovered(s);
  assert.equal(inThread(s.dir, 'check the totals'), 1, 'in the thread once');
  eachOnce(s);
});

test('a message like one of an earlier turn, which the log holds without the line that names it: its runner lost before Codex had it, the recovery sends it', { timeout: 60_000 }, async () => {
  const s = await session(['say first', 'say recovered'], []);
  const { writer, dead } = await cutAt(s, 'go on');
  const first = await lost(s, s.store, writer);
  await first.session.send('go on');
  await until(dead, 'the log cut at the line');
  await gone(first);
  const stopped = await lost(s);
  assert.equal(stopped.session.state, 'open_turn');
  await stopped.session.settleOpenTurn();
  await stopped.session.close();
  // The same words again, placed, and the runner lost before Codex wrote them.
  const drive = await openDrive({ writer: await s.store.open('k'), signal: new AbortController().signal });
  await drive.submit({ id: 'p2', kind: 'prompt', text: 'go on' });
  await placeSubmissions(drive, drive.pending());
  await recovered(s);
  assert.equal(inThread(s.dir, 'go on'), 2, 'in the thread twice, as it was sent');
  eachOnce(s);
});

test('a steer of a turn Codex had finished, the runner lost before the host\'s record of either: the recovery says it taken and sends nothing', { timeout: 60_000 }, async () => {
  const { tool, begun, release } = waiting();
  const s = await session(['call wait {}', 'say not again'], [tool]);
  const inner = await s.store.open('k');
  let cut;
  // The process dies at the append of the turn's end, so the log holds everything Codex did and no end.
  const writer = { key: inner.key, sync: () => inner.sync(), read: () => inner.read(), append: async (records) => {
    if (cut?.signal.aborted || JSON.stringify(records).includes('"type":"turn","status"')) {
      cut.abort(new Error('the process died'));
      throw new Error('the process died');
    }
    return inner.append(records);
  } };
  const first = await lost(s, s.store, writer);
  cut = first.died;
  await first.session.send('go');
  await begun;
  await first.session.steer('check the totals', 'steer-1');
  release();
  await first.session.turnEnd().catch(() => {});
  await first.session.close().catch(() => {});
  assert.equal(turnsOf(await s.folded()).length, 0, 'no end on the log');
  const sent = s.sent().filter((m) => m === 'turn/start').length;
  const next = await recovered(s);
  assert.deepEqual(takenBy(next.events), ['steer-1']);
  assert.equal(s.sent().filter((m) => m === 'turn/start').length, sent, 'Codex had finished: no turn sent');
  assert.equal(toldCodex(s.dir, 'check the totals').length, 1);
});

// The pinned binary's code mode: a steer that comes while a script waits on a host tool reaches the model at the
// script's yield, the request made while the tool is still running.
const binary = verifyCodexBinary(findCodex());
const skip = binary instanceof Error && env.AGENTRUN_CODEX_REQUIRE_BINARY !== '1' ? binary.message : false;
for (const [whose, how] of [['a person\'s', undefined], ['the host\'s own', { origin: { kind: 'server', reason: 'background_ended' } }]]) test(`code mode: ${whose} steer that comes while a script waits on a tool reaches the model at the script\'s yield, before the tool returns`, { skip, timeout: 240_000 }, async () => {
  const usage = { input_tokens: 10, input_tokens_details: null, output_tokens: 2, output_tokens_details: null, total_tokens: 12 };
  const sse = (k, items) => [{ type: 'response.created', response: { id: `resp_${k}` } }, ...items.map((item) => ({ type: 'response.output_item.done', item })), { type: 'response.completed', response: { id: `resp_${k}`, usage } }].map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join('');
  const { tool, begun, release } = waiting();
  let toolDone = false;
  // Not `wait`: code mode has a wait of its own, on a script's cell.
  const held = { ...tool, name: 'pause', call: async (...args) => { const r = await tool.call(...args); toolDone = true; return r; } };
  const seen = [];
  const fetch = async (_url, init) => {
    seen.push({ body: JSON.parse(init.body), toolDone });
    const k = seen.length;
    const items = k === 1
      ? [{ type: 'custom_tool_call', name: 'exec', input: '// @exec: {"yield_time_ms": 1000}\nawait tools.pause({});\ntext("paused");', call_id: 'call_js' }]
      : [{ type: 'message', role: 'assistant', id: `msg_${k}`, content: [{ type: 'output_text', text: 'done' }] }];
    return new Response(sse(k, items), { status: 200, headers: { 'content-type': 'text/event-stream' } });
  };
  const codex = codexAdapter({ model: 'gpt-6-sol', provider: { origin: 'https://provider.invalid', credential: () => 'k' }, sessionsDir: mkdtempSync(join(ROOT, 'cm-')), fetch });
  const store = memorySessionStore();
  const spec = { key: 'cm', label: 'cm', system: [], tools: [held], context: 'fresh' };
  const a = await codex.open(spec, { store, writer: await store.open('cm'), models: { beforeRequest: async () => {}, afterRequest: async () => {} }, signal: new AbortController().signal, onEvent: () => {} });
  await a.send('wait, then answer');
  await begun;
  await a.steer('change of plan', 'steer-cm', 'steer', how);
  await until(() => seen.some((r) => JSON.stringify(r.body.input ?? []).includes('change of plan')), 'a request that holds the steer', 60_000);
  const first = seen.find((r) => JSON.stringify(r.body.input ?? []).includes('change of plan'));
  assert.equal(first.toolDone, false, 'the model had it at the yield, while the tool still ran');
  release();
  await a.turnEnd();
  assert.ok(foldSession('cm', await store.read('cm')).placed.has('steer-cm'));
  await a.close();
});

test('an unidentified user item cannot account for a steer with the same words', async () => {
  const { NativeJournal } = await import('@parcha/agentrun-kernel/process');
  const { owedSubmissions } = await import('../dist/harness.js');
  const { rolloutStream, summarizeRollout } = await import('../dist/rollout.js');
  const store = memorySessionStore();
  const drive = await openDrive({ writer: await store.open('k'), signal: new AbortController().signal });
  await drive.submit({ id: 's1', kind: 'steer', text: 'go on' });
  await placeSubmissions(drive, drive.pending());
  const journal = new NativeJournal(drive);
  const lines = [
    JSON.stringify({ type: 'session_meta', payload: { id: 'thread' } }),
    JSON.stringify({ type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'go on' }] } }),
  ];
  for (const line of lines) journal.append(rolloutStream('thread'), line);
  await journal.flush();
  assert.deepEqual(owedSubmissions(drive.state(), ['s1'], summarizeRollout(lines)).map((s) => s.id), ['s1']);
});
