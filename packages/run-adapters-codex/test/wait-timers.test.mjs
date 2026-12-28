// A wait with a time limit that ends early leaves no timer set: one left behind can hold the process open for the rest of
// its time. Three waits: app-server's exit once its stdout ends (app-server.ts read), each step of a halted drive's final
// mirror (harness.ts bound), and app-server's exit at a drive's end (harness.ts driveOn). Every timer is noted with the
// stack it was set from, and a limit is run out by firing its timer here, never by the clock. No binary, no network.
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { memorySessionStore } from '@parcha/agentrun-kernel/testing';
import { codexAdapter } from '@parcha/agentrun-harness-codex';
import { AppServer } from '../dist/app-server.js';
import { STAND_IN } from './stand-in.mjs';

process.env.AGENTRUN_CODEX_STANDIN = '1';
const ROOT = mkdtempSync(join(tmpdir(), 'agentrun-codex-wait-timers-'));
after(() => rmSync(ROOT, { recursive: true, force: true }));
const { setTimeout: realSet, clearTimeout: realClear } = globalThis;
const until = async (what, ok) => {
  for (let i = 0; !ok(); i++) {
    assert.ok(i < 1000, `never came: ${what}`);
    await new Promise((r) => realSet(r, 20));
  }
};

/** The timers of `ms` set from a stack `from` matches, until the row ends: `set` while neither cleared nor fired. */
function timers(t, ms, from) {
  const noted = [];
  globalThis.setTimeout = (fn, after, ...args) => {
    const one = { set: true };
    one.fire = () => (realClear(one.timer), (one.set = false), fn(...args));
    one.timer = realSet(() => one.fire(), after);
    if (after === ms && from.test(new Error().stack)) noted.push(one);
    return one.timer;
  };
  globalThis.clearTimeout = (timer) => {
    for (const one of noted) if (one.timer === timer) one.set = false;
    realClear(timer);
  };
  t.after(() => Object.assign(globalThis, { setTimeout: realSet, clearTimeout: realClear }));
  return { noted, left: () => noted.filter((one) => one.set) };
}

const READ = /at AppServer\.read /;
const BOUND = /at bound /;
const DRIVE_END = /^(?![\s\S]*at bound )[\s\S]*at (?:async )?driveOn /;

/** An app-server whose stdout has ended, and whose exit is `exited`. */
const ended = (exited) => new AppServer({ send: () => true, end() {}, lines: async function* () {}, exited, stderrTail: () => '' });

/** A session on the stand-in, its `script` what each turn does; `append` stands before each write to the log. */
async function open(t, script, { env = {}, append = async () => {} } = {}) {
  const dir = mkdtempSync(join(ROOT, 'box-'));
  writeFileSync(join(dir, 'script.json'), JSON.stringify(script));
  const said = [];
  const logged = [];
  const adapter = codexAdapter({
    model: 'luna-test', provider: { origin: 'https://provider.invalid', credential: () => 'provider-secret' }, price: () => 0, sessionsDir: join(dir, 'sessions'),
    standIn: { command: process.execPath, args: [STAND_IN], env: { FAKE_CODEX_SCRIPT: join(dir, 'script.json'), FAKE_CODEX_PID: join(dir, 'pid'), FAKE_CODEX_LOG: join(dir, 'log'), ...env } },
    log: (message, fields) => logged.push({ message, ...fields }),
  });
  const writer = await memorySessionStore().open('s1');
  const io = { writer: { ...writer, append: async (records) => (await append(), writer.append(records)) }, models: { beforeRequest: async () => ({ turn: 0 }), afterRequest: async () => {} }, signal: new AbortController().signal, onEvent: (event) => event.type === 'text' && said.push(event.delta) };
  const session = await adapter.open({ key: 's1', label: 'root', system: [], tools: [], context: 'fresh' }, io);
  t.after(() => session.close());
  return { session, said, logged, dir };
}

/** A turn stopped midway, so its drive runs the final mirror; what the mirror could not keep, as the log says it. */
async function stopped(t, append) {
  const { session, said, logged } = await open(t, ['idle'], { append });
  await session.send('go');
  await until('the turn at work', () => said.join('').includes('Working on it.'));
  await session.interrupt();
  await session.turnEnd();
  await session.close();
  return logged.filter((line) => line.message.includes('last rollout lines could not be kept')).map((line) => line.error);
}

test("app-server's exit after its stdout ends: the wait leaves no timer, and a refusal stays its own", async (t) => {
  const { noted, left } = timers(t, 1000, READ);
  assert.match((await ended(Promise.resolve({ code: 3, signal: null })).closed).message, /exited \(code 3\)/);
  assert.equal(noted.length, 1, 'the wait set its limit');
  assert.equal(left().length, 0, 'timers still set after the exit');
  await assert.rejects(ended(Promise.reject(new Error('no exit to read'))).closed, /^Error: no exit to read$/);
  assert.equal(noted.length, 2);
  assert.equal(left().length, 0, 'timers still set after the refusal');
});

test('app-server that never exits after its stdout ends: at the limit the wait says stdout closed', async (t) => {
  const { noted } = timers(t, 1000, READ);
  const { closed } = ended(new Promise(() => {}));
  await until('the limit', () => noted.length === 1);
  noted[0].fire();
  assert.match((await closed).message, /exited \(stdout closed\)/);
});

for (const refusal of [undefined, 'the log is away'])
  test(`a stopped drive's final mirror, ${refusal ? 'its write refused: the refusal is said, and' : 'all kept:'} no step leaves a timer`, { timeout: 60_000 }, async (t) => {
    const { noted, left } = timers(t, 2000, BOUND);
    const said = await stopped(t, async () => { if (refusal && noted.length) throw new Error(refusal); });
    assert.match(said.join('\n'), refusal ? /the log is away/ : /^$/);
    assert.ok(noted.length > 0, 'its steps set their limits');
    assert.equal(left().length, 0, `timers still set of ${noted.length}`);
  });

test("a stopped drive's final mirror whose write never ends: at the limit it is let go", { timeout: 60_000 }, async (t) => {
  const { noted, left } = timers(t, 2000, BOUND);
  let release;
  const held = new Promise((resolve) => (release = resolve));
  let holding = false;
  const said = stopped(t, async () => { if (noted.length) await ((holding = true), held); });
  await until('a write held', () => holding);
  await until('its limit', () => left().length > 0);
  for (const one of left()) one.fire();
  await new Promise((r) => realSet(r, 50));
  release();
  assert.deepEqual(await said, ['not within 2000 ms']);
});

test("app-server's exit at a drive's end: the wait leaves no timer", { timeout: 60_000 }, async (t) => {
  const { noted, left } = timers(t, 2000, DRIVE_END);
  const { session } = await open(t, ['hello']);
  await session.send('go');
  assert.equal((await session.turnEnd()).status, 'completed');
  await until("the drive's end", () => noted.length > 0);
  await session.close();
  assert.equal(noted.length, 1);
  assert.equal(left().length, 0, 'timers still set after the drive');
});

test("app-server that stays after a drive's end: at the limit the drive goes on, and ends it", { timeout: 60_000 }, async (t) => {
  const { noted } = timers(t, 2000, DRIVE_END);
  const { session, dir } = await open(t, ['hello'], { env: { FAKE_CODEX_LINGER: '1' } });
  await session.send('go');
  const turn = session.turnEnd();
  await until('its stdin closed', () => noted.length === 1 && readFileSync(join(dir, 'log'), 'utf8').includes('stdin closed'));
  const pid = Number(readFileSync(join(dir, 'pid'), 'utf8'));
  const alive = () => { try { return process.kill(pid, 0); } catch { return false; } };
  assert.ok(alive(), 'app-server outlives its stdin');
  assert.ok(noted[0].set, 'the wait is still on');
  noted[0].fire();
  assert.equal((await turn).status, 'completed');
  await until('app-server ended by the drive', () => !alive());
});
