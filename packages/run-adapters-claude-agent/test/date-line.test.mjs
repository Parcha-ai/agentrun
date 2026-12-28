// A session resumed on a later day is told that day. The CLI records a session's system prompt at its first request and
// every resume sends the record (the snapshot rule, recovery-note.test.mjs), so a date the host put in the system prompt
// stays the first day's. The day rides in the turn instead: the first message the CLI is sent on a day its model was not
// told starts with the date line (harness.ts dateLine). The session's first day is its recorded prompt's; the host's log
// keeps the person's words.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test as nodeTest } from 'node:test';
import { foldSession } from '@parcha/agentrun-kernel/kernel';
import { journalRecords } from '@parcha/agentrun-kernel/process';
import { memorySessionStore } from '@parcha/agentrun-kernel/testing';
import { claudeAgentAdapter } from '@parcha/agentrun-harness-claude';
import { fakeAnthropic, fakeSdk } from '@parcha/agentrun-harness-claude/testing';

process.env.AGENTRUN_CLAUDE_AGENT_STANDIN = '1';
const test = (name, fn) => nodeTest(name, { timeout: 60_000 }, fn);
const ROOT = mkdtempSync(join(tmpdir(), 'agentrun-claude-date-'));
after(() => rmSync(ROOT, { recursive: true, force: true }));

const SYSTEM = 'Today is 2026-11-11 (UTC). You are running on AgentRun.';
const spec = { key: 'step:dated', label: 'chat', system: [SYSTEM], tools: [], context: 'fresh' };
const models = { beforeRequest: async () => {}, afterRequest: async () => {} };

/** One process's adapter on the fake SDK, reading the day from `clock.now`, with what it sent: each user message the CLI
 *  consumed, and each launch's system prompt by the CLI's snapshot rule. */
async function processOn(t, clock, sessionsDir, zone, extra = {}) {
  const provider = await fakeAnthropic({ reply: () => ({ text: 'ok' }) });
  t.after(() => provider.close());
  const users = [];
  const systems = [];
  const adapter = claudeAgentAdapter({
    model: 'claude-test',
    provider: { origin: provider.url, credential: () => 'provider-secret' },
    price: (_model, usage) => (usage.input + usage.output) / 1e6,
    sessionsDir,
    standIn: { command: process.execPath },
    now: () => clock.now,
    ...(zone ? { zone } : {}),
    ...extra,
    sdk: extra.sdk ?? fakeSdk({ remoteModel: true, mirrorLagMs: 10, onSystem: (s) => systems.push(s), onMessage: (m) => users.push(m.text) }),
  });
  return { adapter, users, systems };
}

const client = () => {
  const frames = [];
  return { frames, send: (frame) => frames.push(frame) };
};
const door = () => ({ submit: async () => {}, interrupt: async () => {} });
async function attachClient(session) {
  const one = client();
  session.attach(one, door());
  for (let i = 0; i < 100 && !one.frames.length; i++) await new Promise((resolve) => setTimeout(resolve, 10));
  assert.ok(one.frames.length > 0, 'the joined terminal received its history');
  return one;
}
const userTexts = (messages) => messages.filter((m) => m?.type === 'user' && typeof m.message?.content === 'string').map((m) => m.message.content);

async function turns(proc, store, texts) {
  const session = await proc.adapter.open(spec, { store, writer: await store.open(spec.key), models, signal: new AbortController().signal, onEvent: () => {} });
  for (const text of texts) {
    await session.send(text);
    assert.equal((await session.turnEnd()).status, 'completed', `the turn ${text} completed`);
  }
  await session.close();
}

test('a session resumed on a later day is told that day once, in its first message of the day; its first day is its recorded prompt\'s', async (t) => {
  const store = memorySessionStore();
  const dir = mkdtempSync(join(ROOT, 's-'));
  const clock = { now: new Date('2026-11-11T09:00:00Z') };

  // Day one: the session's first launch records its system prompt, which names the day. No turn carries a line.
  const first = await processOn(t, clock, dir);
  await turns(first, store, ['first', 'second']);
  assert.deepEqual(first.users, ['first', 'second'], 'on the recorded day no message carries the date');
  assert.deepEqual(first.systems.map((s) => [s.resumed, s.snapshot]), [[false, true], [true, true]], 'the first launch records its prompt; the next turn\'s resumes it');

  // Day two, a new process: the resume sends the recorded prompt (the cache prefix holds), and its first message says today.
  clock.now = new Date('2026-11-12T00:00:05Z');
  const next = await processOn(t, clock, dir);
  await turns(next, store, ['third', 'fourth']);
  assert.ok(next.systems.every((s) => s.resumed && s.snapshot && s.sent.includes(SYSTEM)), `the resume sends the recorded prompt: ${JSON.stringify(next.systems.map((s) => [s.resumed, s.snapshot]))}`);
  assert.deepEqual(next.users, ['Today is Thursday 12 November 2026 (UTC).\n\nthird', 'fourth'], 'the first message on the new day carries it, the next does not');

  // Later the same day, another process: the day was told, in a message the CLI's transcript holds. No line again.
  clock.now = new Date('2026-11-12T23:59:00Z');
  const third = await processOn(t, clock, dir);
  await turns(third, store, ['fifth']);
  assert.deepEqual(third.users, ['fifth'], 'a day told stays told across processes');

  // The host's log keeps the person's words: the line is in the CLI's transcript only.
  const said = foldSession(spec.key, await store.read(spec.key)).submissions.map((s) => s.text);
  assert.deepEqual(said, ['first', 'second', 'third', 'fourth', 'fifth']);
});

test('in America/Los_Angeles the day changes at local midnight, not at UTC midnight, and its line names the zone', async (t) => {
  const zone = 'America/Los_Angeles';
  const store = memorySessionStore();
  const dir = mkdtempSync(join(ROOT, 'la-'));
  // Thursday 12 November, noon in Los Angeles: the session's first launch records its prompt.
  const clock = { now: new Date('2026-11-12T20:00:00Z') };
  const first = await processOn(t, clock, dir, zone);
  await turns(first, store, ['first']);
  assert.deepEqual(first.users, ['first'], 'on the recorded day no message carries the date');

  // UTC midnight has passed (it is 17:00 Thursday in Los Angeles): the local day is the same, so no line.
  clock.now = new Date('2026-11-13T01:00:00Z');
  const evening = await processOn(t, clock, dir, zone);
  await turns(evening, store, ['second']);
  assert.deepEqual(evening.users, ['second'], 'crossing UTC midnight without changing the local day adds no date line');

  // Local midnight has passed (00:30 Friday in Los Angeles): the new local day's line appears once, naming the zone.
  clock.now = new Date('2026-11-13T08:30:00Z');
  const morning = await processOn(t, clock, dir, zone);
  await turns(morning, store, ['third', 'fourth']);
  assert.deepEqual(morning.users, ['Today is Friday 13 November 2026 (America/Los_Angeles).\n\nthird', 'fourth'], 'the first message of the new local day carries its line once');
});

test('a joined terminal sees the new day\'s message without the date line, live and in history', async (t) => {
  const store = memorySessionStore();
  const dir = mkdtempSync(join(ROOT, 'attach-'));
  const clock = { now: new Date('2026-11-11T09:00:00Z') };
  const proc = await processOn(t, clock, dir, undefined, { attach: true });
  const session = await proc.adapter.open(spec, { store, writer: await store.open(spec.key), models, signal: new AbortController().signal, onEvent: () => {} });
  t.after(() => session.close());

  await session.send('first');
  assert.equal((await session.turnEnd()).status, 'completed');

  const live = await attachClient(session);
  clock.now = new Date('2026-11-12T00:00:05Z');
  await session.send('second');
  assert.equal((await session.turnEnd()).status, 'completed');

  assert.deepEqual(userTexts(live.frames.slice(1).map((f) => f.message)), ['second'], 'live terminal gets the message without the date line');
  const later = await attachClient(session);
  assert.deepEqual(userTexts(later.frames[0].history), ['first', 'second'], 'a terminal joining afterwards reads both messages as typed');
  assert.deepEqual(proc.users, ['first', 'Today is Thursday 12 November 2026 (UTC).\n\nsecond'], 'the model still gets the date line once');
});

test('a steered message on a new day is shown without the date line, live and in history', async (t) => {
  const store = memorySessionStore();
  const dir = mkdtempSync(join(ROOT, 'steer-'));
  const clock = { now: new Date('2026-11-11T09:00:00Z') };
  let inside;
  let release;
  const started = new Promise((resolve) => (inside = resolve));
  const released = new Promise((resolve) => (release = resolve));
  const wait = { name: 'wait', description: 'Wait.', inputSchema: { type: 'object' }, replay: 'safe', call: async () => { inside(); await released; return { text: 'waited' }; } };
  const users = [];
  const sdk = fakeSdk({ mirrorLagMs: 10, script: (text) => (text.endsWith('go') ? 'call wait {}' : undefined), reply: ({ steers }) => steers.at(-1) ?? 'no steer', onMessage: (m) => users.push(m.text) });
  const proc = await processOn(t, clock, dir, undefined, { attach: true, sdk });
  const steerSpec = { ...spec, key: 'step:dated-steer', tools: [wait] };
  const session = await proc.adapter.open(steerSpec, { store, writer: await store.open(steerSpec.key), models, signal: new AbortController().signal, onEvent: () => {} });
  t.after(() => session.close());

  await session.send('go');
  await started;

  const live = await attachClient(session);
  clock.now = new Date('2026-11-12T00:00:05Z');
  await session.steer('check the totals', 'steer-1');
  release();
  assert.equal((await session.turnEnd()).status, 'completed');

  assert.deepEqual(userTexts(live.frames.slice(1).map((f) => f.message)), ['check the totals'], 'live terminal gets the steered message without the date line');
  const later = await attachClient(session);
  assert.deepEqual(userTexts(later.frames[0].history), ['go', 'check the totals'], 'a terminal joining afterwards reads both messages as typed');
  assert.deepEqual(users, ['go', 'Today is Thursday 12 November 2026 (UTC).\n\ncheck the totals'], 'the model still gets the date line once');
});

test('a message the person begins with "Today is ... (UTC)." on the first day is shown whole', async (t) => {
  const store = memorySessionStore();
  const dir = mkdtempSync(join(ROOT, 'own-'));
  const clock = { now: new Date('2026-11-11T09:00:00Z') };
  const proc = await processOn(t, clock, dir, undefined, { attach: true });
  const session = await proc.adapter.open(spec, { store, writer: await store.open(spec.key), models, signal: new AbortController().signal, onEvent: () => {} });
  t.after(() => session.close());

  const live = await attachClient(session);
  const typed = 'Today is Wednesday 11 November 2026 (UTC).\n\nhello';
  await session.send(typed);
  assert.equal((await session.turnEnd()).status, 'completed');

  assert.deepEqual(userTexts(live.frames.slice(1).map((f) => f.message)), [typed], 'live terminal shows the person\'s own sentence whole');
  const later = await attachClient(session);
  assert.deepEqual(userTexts(later.frames[0].history), [typed], 'a terminal joining afterwards reads the person\'s own sentence whole');
  assert.deepEqual(proc.users, [typed]);
});

test('a server\'s note on the new day\'s message: the model gets the note, the day and the words; a joined terminal sees the words', async (t) => {
  const store = memorySessionStore();
  const dir = mkdtempSync(join(ROOT, 'note-'));
  const clock = { now: new Date('2026-11-11T09:00:00Z') };
  const proc = await processOn(t, clock, dir, undefined, { attach: true });
  let due = [];
  const hostNotes = { due: () => due, told: async (said) => void (due = due.filter((one) => !said.includes(one))) };
  const session = await proc.adapter.open(spec, { store, writer: await store.open(spec.key), models, signal: new AbortController().signal, onEvent: () => {}, hostNotes });
  t.after(() => session.close());

  await session.send('first');
  assert.equal((await session.turnEnd()).status, 'completed');
  const live = await attachClient(session);
  clock.now = new Date('2026-11-12T00:00:05Z');
  due = ['AgentRun server note: your computer was replaced.'];
  await session.send('second');
  assert.equal((await session.turnEnd()).status, 'completed');

  const lines = journalRecords(foldSession(spec.key, await store.read(spec.key)), 'claude').map((record) => record.data).filter((line) => line?.type === 'user');
  assert.deepEqual(lines.at(-1).message.content, [
    { type: 'text', text: '<system-reminder>AgentRun server note: your computer was replaced.</system-reminder>' },
    { type: 'text', text: 'Today is Thursday 12 November 2026 (UTC).\n\nsecond' },
  ], 'the model has the note, the day and the words');
  assert.deepEqual(userTexts(live.frames.slice(1).map((f) => f.message)), ['second'], 'live');
  const later = await attachClient(session);
  assert.deepEqual(userTexts(later.frames[0].history), ['first', 'second'], 'joining afterwards');
});
